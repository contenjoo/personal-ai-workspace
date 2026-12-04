import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../server.mjs';

test('local HTTP flow stores preferences, produces a calendar and maintains a durable reminder', async t => {
  process.env.GYEOT_HOME = mkdtempSync(join(tmpdir(),'gyeot-http-'));
  const event = {title:'긴 일정 '.repeat(23).trim(),date:'2099-04-13',start:'14:00',end:'15:00',location:'서울, 2층; A'};
  const s=createServer({providers:async()=>[],run:async({preferences})=>{
    assert.equal(preferences,'짧게'); return {title:'회의 준비',body:'준비물\n목록',event};
  }});
  await new Promise(r=>s.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>s.close(r)));
  const origin='http://127.0.0.1:'+s.address().port;
  const call=(path,method='GET',body,from=origin)=>fetch(origin+path,{
    method,headers:{Origin:from,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),
  });
  assert.equal((await call('/')).status,200);
  assert.equal((await call('/api/preferences','PUT',{preferences:'test'},'https://elsewhere.invalid')).status,403);
  assert.equal((await call('/api/preferences','PUT',{preferences:'짧게'})).status,200);
  const taskRes=await call('/api/tasks','POST',{provider:'codex',request:'회의 등록해 줘'});
  assert.equal(taskRes.status,201);
  const task=await taskRes.json();
  const url='/api/tasks/'+task.id;
  const calendar=await (await call(url+'/calendar.ics')).text();
  assert.match(calendar,/DTSTART:20990413T140000\r\n/);
  assert.ok(calendar.split('\r\n').every(line=>Buffer.byteLength(line)<=75));
  assert.ok(calendar.includes('LOCATION:서울\\, 2층\\; A'));
  assert.ok(calendar.includes('DESCRIPTION:준비물\\n목록'));
  const reminder=await (await call(url+'/reminder','POST',{})).json();
  assert.deepEqual(await (await call(url+'/reminder','POST',{})).json(),reminder);
  let state=await (await call('/api/state')).json();
  assert.equal(state.reminders[0].taskId,task.id);
  assert.equal(state.tasks[0].id,task.id);
  assert.deepEqual(await (await call(url+'/reminder','DELETE',{})).json(),{});
  state=await (await call('/api/state')).json();
  assert.equal(state.reminders.length,0);
  assert.ok(state.nativeConfig.mcpServers.gyeot.args[0].endsWith('mcp.mjs'));
  const auth=await (await call('/api/auth/chatgpt/start','POST',{})).json();
  assert.equal(new URL(auth.url).host,'auth.openai.com');
  assert.equal(new URL(auth.url).searchParams.get('redirect_uri'),origin+'/auth/callback');
  assert.equal((await call('/auth/callback?state=invalid')).status,400);
});

