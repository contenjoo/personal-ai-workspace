import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from '../server.mjs';

test('업데이트 확인은 설치판에만 연결하며 수동 갱신에는 같은 출처가 필요하다',async t=>{
  const base=await mkdtemp(join(tmpdir(),'desktop-update-http-'));
  process.env.GYEOT_HOME=base;
  t.after(()=>rm(base,{recursive:true,force:true}));
  for (const installed of [true,false]) {
    const calls=[];
    const desktopUpdates={check:async({force})=>{calls.push(force);return {currentVersion:'0.13.2',latestVersion:'0.14.0',state:'available'};}};
    const app=createServer({installed,desktopUpdates,providers:async()=>[]});
    await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
    try{
      const root='http://127.0.0.1:'+app.address().port;
      assert.equal((await fetch(root+'/api/desktop/updates',{headers:{Origin:'https://example.com'}})).status,403);
      const get=await (await fetch(root+'/api/desktop/updates')).json();
      const check=from=>fetch(root+'/api/desktop/updates/check',{method:'POST',headers:{Origin:from,'Content-Type':'application/json'},body:'{}'});
      assert.equal((await check('https://example.com')).status,403);
      const manual=await(await check(root)).json();
      assert.equal(get.state,installed?'available':'unsupported');assert.equal(manual.state,get.state);
      assert.deepEqual(calls,installed?[false,true]:[]);
    } finally {await new Promise(resolve=>app.close(resolve));}
  }
});