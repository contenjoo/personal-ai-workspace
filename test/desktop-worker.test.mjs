import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {copyFile,mkdir,mkdtemp,readFile,rm,symlink} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';

const execute=promisify(execFile);
const entry=fileURLToPath(new URL('../desktop-worker.mjs',import.meta.url));

test('Mac launchers rejoin a Korean path in either Unicode form and replace a different installation',
  {skip:process.platform!=='darwin',timeout:60_000},async t=>{
    const temp=await mkdtemp(join(tmpdir(),'workspace-unicode-'));
    const home=join(temp,'profile');
    const env={...process.env,GYEOT_HOME:home,GYEOT_PORT:'0',NODE_OPTIONS:'--preserve-symlinks-main'};
    const marker=async()=>JSON.parse(await readFile(join(home,'desktop-worker.json')));
    const cmd=(file,mode)=>execute(process.execPath,[file,mode],{env,timeout:30_000});
    const makeInstall=async name=>{
      const dir=join(temp,name);await mkdir(dir);
      for(const file of ['desktop-worker.mjs','desktop-identity.mjs','package.json']){
        await copyFile(join(dirname(entry),file),join(dir,file));
      }
      await symlink(join(dirname(entry),'server.mjs'),join(dir,'server.mjs'));
      return join(dir,'desktop-worker.mjs');
    };
    const first=await makeInstall('작업실');
    const other=await makeInstall('다른 작업실');
    t.after(async()=>{
      try {await cmd(other,'stop');} finally {await rm(temp,{recursive:true,force:true});}
    });
    await cmd(first,'ensure');
    const initial=await marker();
    // Use the other spelling of the actual persisted path, independent of the FS spelling.
    const alternate=initial.entry===initial.entry.normalize('NFC')?initial.entry.normalize('NFD'):initial.entry.normalize('NFC');
    assert.notEqual(alternate,initial.entry);
    await cmd(alternate,'ensure');
    const joined=await marker();
    assert.equal(joined.id,initial.id);
    assert.equal(joined.pid,initial.pid);
    await cmd(other,'ensure');
    assert.notEqual((await marker()).id,initial.id);
  });

test('a per-user worker survives the UI launcher, joins concurrent launches and recovers after process loss', {timeout:60_000}, async t=>{
  const home=await mkdtemp(join(tmpdir(),'workspace-worker-'));
  // Deliberately occupy the preferred HTTP port with an unrelated local service.
  const occupied=createServer(socket=>socket.end());
  await new Promise(resolve=>occupied.listen(0,'127.0.0.1',resolve));
  const env={...process.env,GYEOT_HOME:home,GYEOT_PORT:String(occupied.address().port)};
  const command=mode=>execute(process.execPath,[entry,mode],{env,windowsHide:true,timeout:35_000});
  t.after(async()=>{
    try {await command('stop');} finally {
      await new Promise(resolve=>occupied.close(resolve));await rm(home,{recursive:true,force:true});
    }
  });
  const ready=async()=>{
    const {stdout}=await command('ensure');
    const match=/^WORKSPACE_READY (\d+)$/.exec(stdout.trim());assert.ok(match,stdout);
    return Number(match[1]);
  };
  const [first,second]=await Promise.all([ready(),ready()]);
  assert.equal(first,second);assert.notEqual(first,Number(env.GYEOT_PORT));
  const endpoint=port=>'http://127.0.0.1:'+port;
  const identity=async port=>(await fetch(endpoint(port)+'/api/desktop/identity')).json();
  const old=await identity(first);
  assert.match(old.instance,/^[0-9a-f-]{36}$/);
  assert.equal(old.instance,JSON.parse(await readFile(join(home,'desktop-worker.json'))).id);
  // Both launcher commands have exited; UI-independent writes and reattachment still work.
  const pref=await fetch(endpoint(first)+'/api/preferences',{method:'PUT',
    headers:{origin:endpoint(first),'content-type':'application/json'},body:JSON.stringify({preferences:'worker QA'})});
  assert.equal(pref.status,200);
  assert.equal((await identity(await ready())).instance,old.instance);
  // Simulate an abrupt OS stop on this disposable profile without editing its state.
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(join(home,'desktop-worker-lock.sqlite'));
  assert.throws(()=>db.exec('BEGIN EXCLUSIVE'),/locked|busy/i);db.close();
  const marker=JSON.parse(await readFile(join(home,'desktop-worker.json')));
  assert.ok(Number.isSafeInteger(marker.pid) && marker.pid>1);
  process.kill(marker.pid,'SIGKILL');
  for(let n=0;n<100;n++){
    try {await identity(first);} catch {break;}
    await delay(25);
  }
  const next=await ready();assert.notEqual((await identity(next)).instance,old.instance);
  const state=await(await fetch(endpoint(next)+'/api/state')).json();
  assert.equal(state.preferences,'worker QA');
  await command('stop');
  await assert.rejects(fetch(endpoint(next)+'/api/desktop/identity'));
});
