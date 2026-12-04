import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from '../server.mjs';
import {finishCanvaTask} from '../canva-actions.mjs';
import {addTask,getTask} from '../store.mjs';

const profile = await mkdtemp(join(tmpdir(),'workspace-canva-actions-'));
process.env.GYEOT_HOME=profile;
test.after(()=>rm(profile,{recursive:true,force:true}));
const draft={transactionId:'fixture-private-id',designId:'DAexample',title:'새 디자인',from:'전',to:'후',page:1,format:null};
const plan={title:'문구 변경',body:'전 → 후',sources:[{title:'새 디자인',url:'https://www.canva.com/design/DAexample/edit'}]};
const makeTask=extra=>addTask({...plan,request:'문구 변경',provider:'codex',canvaDraft:{...draft,...extra}},{id:randomUUID(),fingerprint:'qa'});

test('chat exposes the staged change, requires an explicit decision and accepts only one remote commit',async t=>{
  let commits=0;
  const server=createServer({providers:async()=>[],canva:{finishTextEdit:async (id,action)=>{
    commits++;assert.equal(id,draft.transactionId);assert.equal(action,'commit');return {status:'committed'};
  }},runWork:async()=>({...plan,canvaDraft:draft})});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
  const origin='http://127.0.0.1:'+server.address().port;
  const post=(path,body,headers={})=>fetch(origin+path,{method:'POST',headers:{origin,'content-type':'application/json',...headers},body:JSON.stringify(body)});
  const result=await post('/api/work',{provider:'codex',request:'테스트',clientRequestId:randomUUID()});
  assert.equal(result.status,201);const staged=await result.json();
  assert.equal(staged.canvaDraft.state,'pending');assert.equal(commits,0);
  const path='/api/tasks/'+staged.id+'/canva';
  assert.equal((await post(path,{action:'commit'},{origin:'null'})).status,403);
  assert.equal((await post(path,{action:'export'})).status,400);
  assert.equal((await post(path,{action:'yes'})).status,400);
  const work=await post('/api/work',{provider:'codex',request:'변경 적용',previousTaskId:staged.id,clientRequestId:randomUUID()});
  assert.equal(work.status,201);assert.match((await work.json()).body,/저장했습니다/);
  assert.equal((await(await post(path,{action:'commit'})).json()).task.canvaDraft.state,'saved');
  assert.equal(commits,1);
  const state=await(await fetch(origin+'/api/state')).json();
  assert.ok(!JSON.stringify(state.tasks).includes('fixture-private-id'));
});
test('retry downloads after a confirmed save without repeating the edit',async()=>{
  let commits=0, exports=0;
  const task=makeTask({format:'pdf'});
  const canva={finishTextEdit:async()=>{commits++;return {status:'committed'};},exportDesign:async()=>{
    if (++exports===1) throw Error('interrupted');
    return {urls:['fixture']};
  }};
  const files=[{id:randomUUID(),name:'새 디자인.pdf',kind:'file',size:182}];
  assert.equal((await finishCanvaTask(task.id,'commit',canva)).canvaDraft.state,'export_failed');
  assert.equal((await finishCanvaTask(task.id,'export',canva,async()=>files)).canvaDraft.state,'exported');
  assert.deepEqual(getTask(task.id).artifacts,files);
  assert.equal(commits,1);assert.equal(exports,2);
});
test('cancellation and uncertain outcomes never trigger a subsequent remote save',async()=>{
  const cancelled=makeTask({format:'pdf'});
  const canva={finishTextEdit:async()=>({status:'cancelled'})};
  assert.equal((await finishCanvaTask(cancelled.id,'cancel',canva)).canvaDraft.state,'cancelled');
  let n=0;
  const other={finishTextEdit:async()=>{n++;throw Error('connection lost');}};
  const failed=makeTask({});
  await finishCanvaTask(failed.id,'commit',other);
  await finishCanvaTask(failed.id,'commit',other);
  assert.equal(getTask(failed.id).canvaDraft.state,'unknown');assert.equal(n,1);
});
test('simultaneous approvals send only one request to Canva',async()=>{
  let release, started;
  const waiting=new Promise(resolve=>{release=resolve;});
  const ready=new Promise(resolve=>{started=resolve;});
  const task=makeTask({});let calls=0;
  const client={finishTextEdit:async()=>{calls++;started();await waiting;return {status:'committed'};}};
  const first=finishCanvaTask(task.id,'commit',client);
  await ready;
  assert.equal((await finishCanvaTask(task.id,'commit',client)).canvaDraft.state,'committing');
  release();assert.equal((await first).canvaDraft.state,'saved');assert.equal(calls,1);
});
