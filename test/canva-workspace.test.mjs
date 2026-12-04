import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createCanvaWorkspace} from '../canva-workspace.mjs';

test('Canva 경로 선택·해제와 늦은 연결 응답이 다른 계정 경로를 바꾸지 않는다',async t=>{
  const home=await mkdtemp(join(tmpdir(),'canva-selection-'));
  process.env.GYEOT_HOME=home;
  t.after(()=>rm(home,{recursive:true,force:true}));
  let removed=false, pause, start;
  const oauth={
    status:()=>({connected:!removed,configured:true,managed:false}),
    begin:()=>({authorizationUrl:'test'}),
    complete:async()=>{},
    disconnect(){removed=true;},
  };
  const bridge={available:async()=>true,search:async()=>'claude',
    listTools:async()=>{start?.();if (pause) await pause.promise;return ['search-designs'];}};
  const via=createCanvaWorkspace({oauth,bridge,remote:{search:async()=>'direct'}});
  const origin='http://127.0.0.1:4817';
  assert.equal(await via.search('test'),'direct');
  via.begin({origin});
  await via.useClaude();
  await assert.rejects(via.complete({origin}),/선택이 바뀌/);
  assert.equal(await via.search('test'),'claude');
  assert.equal(removed,false);
  via.disconnect();
  assert.equal(removed,false);
  assert.equal((await via.status(origin)).connected,false);
  assert.throws(()=>via.search('test'),/연결/);
  const entered=Promise.withResolvers();
  start=entered.resolve; pause=Promise.withResolvers();
  const trying=via.useClaude();
  await entered.promise;
  via.disconnect();
  pause.resolve();
  await assert.rejects(trying,/선택이 바뀌/);
  assert.equal((await via.status(origin)).connected,false);
  via.begin({origin});await via.complete({origin});
  assert.equal(await via.search('test'),'direct');
  via.disconnect();assert.equal(removed,true);
});
