import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {createServer} from '../server.mjs';
import {InputError} from '../store.mjs';

test('로컬 대화 선택·중복 가져오기·원본 없이 재열기·후속 요청의 대화 맥락',async t => {
  const dir=await mkdtemp(join(tmpdir(),'import-chat-'));
  process.env.GYEOT_HOME=dir;
  const updatedAt='2025-11-01T03:04:05.000Z';
  const item={id:'codex-fixture',provider:'codex',title:'프로젝트 회의',updatedAt};
  const messages=[{role:'user',text:'회의 이름을 정해 줘'},{role:'assistant',text:'프로젝트 이름은 하늘 회의입니다.'}];
  let readable=true;
  const calls=[];
  const server=createServer({
    providers:async()=>[],
    localHistorySources:{
      list:async({query})=>({items:item.title.includes(query)?[item]:[],total:1,hasMore:false}),
      read:async id=>{await new Promise(resolve=>setImmediate(resolve));if(!readable || id!==item.id)throw new InputError('대화가 없습니다.');return {...item,messages};},
    },
    runWork:async ctx=>{calls.push(ctx);return {title:'회의 확인',body:'하늘 회의입니다.',files:[]};},
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});});
  const origin='http://127.0.0.1:'+server.address().port;
  const post=(path,body,from=origin)=>fetch(origin+path,{method:'POST',headers:{'Content-Type':'application/json',Origin:from},body:JSON.stringify(body)});
  const list=async()=> (await (await fetch(origin+'/api/local-history?provider=codex&q='+encodeURIComponent('프로젝트'))).json()).items;
  assert.equal((await list())[0].taskId,null);
  assert.equal((await fetch(origin+'/api/local-history',{headers:{'Sec-Fetch-Site':'cross-site'}})).status,403);
  assert.equal((await post('/api/local-history/import',{id:item.id},'https://example.com')).status,403);
  assert.equal((await fetch(origin+'/api/local-history?offset=-1')).status,400);
  assert.equal((await post('/api/local-history/import',{id:'not-known'})).status,400);
  const imports=await Promise.all([1,2].map(()=>post('/api/local-history/import',{id:item.id}).then(r=>r.json())));
  assert.equal(imports[0].taskId,imports[1].taskId);
  assert.equal(imports.filter(x=>x.imported).length,1);
  const taskId=imports[0].taskId;
  readable=false;
  assert.equal((await list())[0].taskId,taskId);
  assert.equal((await (await post('/api/local-history/import',{id:item.id})).json()).taskId,taskId);
  const state=await (await fetch(origin+'/api/state')).json();
  assert.equal(state.tasks.length,1);assert.equal(state.tasks[0].createdAt,updatedAt);
  assert.equal(state.tasks[0].localHistory.count,2);
  assert.ok(!JSON.stringify(state.tasks).includes('하늘 회의입니다.'));
  const chat=await (await fetch(origin+'/api/local-history/chat/'+taskId)).json();
  assert.deepEqual(chat.messages.map(({role,text})=>({role,text})),messages);
  assert.equal(calls.length,0);
  const reply=await post('/api/work',{request:'아까 정한 이름을 알려 줘',provider:'codex',previousTaskId:taskId});
  assert.equal(reply.status,201);assert.equal((await reply.json()).parentId,taskId);
  assert.deepEqual(calls[0].previous[0].messages,messages);
});
