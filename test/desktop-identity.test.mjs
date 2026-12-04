import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from '../server.mjs';

test('설치 앱은 같은 데이터 폴더의 로컬 작업실만 인증하고 상태 조회에는 개인 데이터를 포함하지 않는다',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'workspace-desktop-identity-'));
  process.env.GYEOT_HOME=folder;
  const server=createServer();
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));await rm(folder,{recursive:true,force:true});});
  const url='http://127.0.0.1:'+server.address().port+'/api/desktop/identity';
  const basic=await (await fetch(url)).json();
  assert.deepEqual(Object.keys(basic).sort(),['app','protocol','version']);
  assert.equal(basic.app,'personal-agent-workspace');
  assert.equal((await fetch(url+'?challenge=bad')).status,400);
  const challenges=[randomUUID(),randomUUID()];
  const rows=await Promise.all(challenges.map(async nonce=>(await fetch(url+'?challenge='+nonce)).json()));
  const keyFile=join(folder,'desktop-identity.key'),key=await readFile(keyFile,'ascii');
  if (process.platform!=='win32') assert.equal((await stat(keyFile)).mode&0o777,0o600);
  for(let i=0;i<rows.length;i++) assert.equal(rows[i].proof,createHmac('sha256',key).update(challenges[i]).digest('hex'));
  assert.notEqual(rows[0].proof,rows[1].proof);
  assert.equal((await fetch(url,{headers:{'sec-fetch-site':'cross-site'}})).status,403);
});
