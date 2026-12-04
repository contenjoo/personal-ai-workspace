import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,readFile,rename,rm,stat,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {desktopIdentity} from './desktop-identity.mjs';
import manifest from './package.json' with {type:'json'};

const entry=fileURLToPath(import.meta.url);
const profile=resolve(process.env.GYEOT_HOME || join(homedir(),'.gyeot'));
const infoPath=join(profile,'desktop-worker.json');
const stopFile=id=>join(profile,'desktop-stop-'+id);
const idFormat=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const preferred=Number(process.env.GYEOT_PORT ?? 4817);

async function readInfo() {
  try {
    const info=JSON.parse(await readFile(infoPath,'utf8'));
    if (idFormat.test(info.id) && Number.isInteger(info.port) && info.port>=1 && info.port<=65535) return info;
  } catch (error) {if (error.code!=='ENOENT' && !(error instanceof SyntaxError)) throw error;}
  return null;
}

async function verified(info) {
  if (!info) return false;
  const challenge=randomUUID();
  try {
    const local=await desktopIdentity(challenge,profile);
    const response=await fetch('http://127.0.0.1:'+info.port+'/api/desktop/identity?challenge='+challenge,
      {signal:AbortSignal.timeout(1400),redirect:'error'});
    if (!response.ok) return false;
    const chunks=[];
    let total=0;
    for await (const part of response.body) {
      total+=part.length;
      if (total>4096) return false;
      chunks.push(part);
    }
    const content=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return content.app===manifest.name && content.protocol===1 && content.instance===info.id &&
      content.version===info.version && content.proof===local.proof;
  } catch {return false;}
}

// The OS releases this separate SQLite database lock even after a forced shutdown.
// It never locks the database containing conversations and job checkpoints.
function claimProfile() {
  const lock=new DatabaseSync(join(profile,'desktop-worker-lock.sqlite'));
  try {lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');return lock;}
  catch(error) {
    lock.close();
    if (error.errcode===5 || error.errcode===6) return null;
    throw error;
  }
}

async function requestStop(info) {
  const path=stopFile(info.id);
  await writeFile(path,'stop',{mode:0o600});
  for (let attempt=0;attempt<150;attempt++) {
    if ((await readInfo())?.id!==info.id) return;
    if (!await verified(info)) {
      const probe=claimProfile();
      if (probe) {probe.close();return;}
    }
    await delay(150);
  }
  throw Error('이전 실행기가 작업을 정리하고 있습니다. 잠시 뒤 다시 열어 주세요.');
}

async function sameEntry(path) {
  if (path===entry) return true;
  if (process.platform!=='darwin' || typeof path!=='string' || path.normalize('NFC')!==entry.normalize('NFC')) return false;
  // AppKit and command-line tools can spell the same Korean installation path differently.
  try {
    const [stored,current]=await Promise.all([stat(path,{bigint:true}),stat(entry,{bigint:true})]);
    return stored.dev===current.dev && stored.ino===current.ino;
  } catch {return false;}
}

async function launch() {
  let info=await readInfo();
  if (await verified(info)) {
    if (info.version===manifest.version && await sameEntry(info.entry)) return info.port;
    await requestStop(info);
  }
  let child;
  for (let attempt=0;attempt<140;attempt++) {
    // A previous worker can lose its HTTP socket shortly before releasing its OS lock.
    // If our candidate lost that race, retry after the previous process has finished.
    if (!child || (attempt%10===0 && (child.exitCode!==null || child.signalCode!==null))) {
      child=spawn(process.execPath,[entry,'run'],{env:process.env,cwd:dirname(entry),
        detached:true,stdio:'ignore',windowsHide:true});
      await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});
      child.unref();
    }
    info=await readInfo();
    if (info?.version===manifest.version && await sameEntry(info.entry) && await verified(info)) return info.port;
    await delay(150);
  }
  throw Error('백그라운드 실행기가 시작되지 않았습니다. 설치 폴더와 로컬 데이터 접근을 확인해 주세요.');
}

function listen(server,port) {
  return new Promise((resolve,reject)=>{
    function failed(error) {server.removeListener('listening',ready);reject(error);}
    function ready() {server.removeListener('error',failed);resolve(server.address().port);}
    server.once('error',failed);server.once('listening',ready);server.listen(port,'127.0.0.1');
  });
}

async function run() {
  const lock=claimProfile();
  if (!lock) return;
  const id=randomUUID();
  let server, poll, closing=false;
  const stop=()=>{
    if (closing) return;
    closing=true;
    clearInterval(poll);
    server?.close();
  };
  try {
    process.env.WORKSPACE_DESKTOP='1';
    process.env.WORKSPACE_BACKGROUND_INSTANCE=id;
    delete process.env.WORKSPACE_DESKTOP_PARENT_PID;
    const {createServer}=await import('./server.mjs');
    server=createServer();
    let port;
    try {port=await listen(server,preferred);}
    catch (error) {if (error.code!=='EADDRINUSE' || preferred===0) throw error;port=await listen(server,0);}
    const ended=new Promise(resolve=>server.once('close',resolve));
    const info={id,version:manifest.version,entry,port,pid:process.pid};
    const temp=infoPath+'.'+id;
    await writeFile(temp,JSON.stringify(info),{mode:0o600});
    await rename(temp,infoPath);
    process.once('SIGINT',stop);process.once('SIGTERM',stop);
    poll=setInterval(async()=>{
      try {await readFile(stopFile(id));stop();}
      catch (error) {if (error.code!=='ENOENT') console.error('실행기 종료 상태를 확인할 수 없습니다.');}
    },500);
    await ended;
  } finally {
    clearInterval(poll);
    process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);
    if (server?.listening) server.close();
    if ((await readInfo())?.id===id) await rm(infoPath,{force:true});
    await rm(stopFile(id),{force:true});
    lock.close();
  }
}

try {
  await mkdir(profile,{recursive:true,mode:0o700});
  const mode=process.argv[2];
  if (mode==='ensure') console.log('WORKSPACE_READY '+await launch());
  else if (mode==='run') await run();
  else if (mode==='stop') {
    const info=await readInfo();
    if (await verified(info)) await requestStop(info);
  } else throw Error('실행기 명령을 확인해 주세요.');
} catch (error) {
  console.error(error.message);
  process.exitCode=1;
}
