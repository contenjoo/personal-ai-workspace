import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {createServer} from '../server.mjs';
import {geminiWindows} from '../usage-limits.mjs';

test('Google 로그인은 작업실 버튼에서 열고 이전 Gemini CLI 대화도 가져올 수 있다', async t=>{
  const dir=await mkdtemp(join(tmpdir(),'gemini-workspace-http-'));
  process.env.GYEOT_HOME=dir;
  let opened=0;
  const source={id:'gemini:00000000-0000-4000-8000-000000000001',provider:'gemini',title:'글쓰기',updatedAt:'2026-10-01T01:30:00.000Z'};
  const server=createServer({providers:async()=>[],openGeminiLogin:async()=>{opened++;return {opened:true};},
    localHistorySources:{list:async opts=>({items:opts.provider==='gemini'?[source]:[],total:1,hasMore:false}),
      read:async()=>({...source,messages:[{role:'user',text:'제목을 써 줘.'},{role:'assistant',text:'가을 비.'}]})}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});});
  const origin='http://127.0.0.1:'+server.address().port;
  const post=(path,body,from=origin)=>fetch(origin+path,{method:'POST',headers:{Origin:from,'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await post('/api/auth/gemini/start',{},'https://example.org')).status,403);assert.equal(opened,0);
  assert.deepEqual(await(await post('/api/auth/gemini/start',{})).json(),{opened:true});assert.equal(opened,1);
  assert.equal((await(await fetch(origin+'/api/local-history?provider=gemini')).json()).items[0].id,source.id);
  const {taskId}=await(await post('/api/local-history/import',{id:source.id})).json();
  assert.equal((await(await fetch(origin+'/api/local-history/chat/'+taskId)).json()).provider,'gemini');
});

test('공식 Google 응답의 Gemini 5시간·주간 사용률만 표시한다',()=>{
  const reset='2026-12-05T10:20:30.000Z';
  const groups=[{buckets:[
    {id:'gemini-5h',window:'5h',remaining_fraction:0.75,reset_time:reset},
    {id:'gemini-weekly',window:'weekly',remaining_fraction:1,reset_time:reset},
    {id:'3p-5h',window:'5h',remaining_fraction:0.4},{id:'gemini-invalid',remaining_fraction:-1},
  ]}];
  assert.deepEqual(geminiWindows(groups),[{label:'5시간',usedPercent:25,resetsAt:reset},{label:'주간',usedPercent:0,resetsAt:reset}]);
});