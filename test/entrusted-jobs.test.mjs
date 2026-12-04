import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {createEntrustedJobs} from '../entrusted-jobs.mjs';
import {nextOccurrence,normalizeSchedule} from '../entrusted-schedule.mjs';
import {createServer} from '../server.mjs';
import {addTask,getTask,listTasks,openStore} from '../store.mjs';

const base=await mkdtemp(join(tmpdir(),'workspace-entrusted-'));
process.env.GYEOT_HOME=base;
after(async()=>{openStore().close();await rm(base,{recursive:true,force:true});});
const request=extra=>({request:'자료의 핵심을 한 문단으로 정리해 줘.',provider:'codex',clientRequestId:randomUUID(),...extra});
const result=(body,id,options)=>addTask({provider:'codex',title:'자료 정리',body:'검토한 결과입니다.',request:body.request,
  parentId:body.previousTaskId,entrustedJobId:options.jobId,inputs:[],artifacts:[]},{id,fingerprint:'test'});
test('registration survives replay and returns exactly one result under the original chat',async()=>{
  let calls=0;
  const jobs=createEntrustedJobs({execute:(...args)=>{calls++;return result(...args);}});
  const old=addTask({provider:'codex',title:'준비',request:'회의 자료',body:'자료를 준비합니다.'});
  const body=request({previousTaskId:old.id});
  const a=await jobs.submit(body);const b=await jobs.submit(body);
  assert.equal(a.task.id,b.task.id);assert.equal(a.task.parentId,old.id);assert.equal(a.job.status,'queued');
  await assert.rejects(jobs.submit({...body,request:'다른 요청'}),/다른 업무/);
  await jobs.tick();await jobs.tick();
  const job=jobs.list().find(j=>j.id===a.job.id);
  assert.equal(calls,1);assert.equal(job.status,'done');assert.equal(getTask(job.taskId).parentId,a.task.id);
  assert.ok(a.task.entrustedAnchor);assert.equal(getTask(job.taskId).entrustedJobId,a.job.id);
});
test('catch-up weekday registration, explicit folder, no-change, pause and one manual result',async()=>{
  const dir=await mkdtemp(join(base,'자료-'));
  await writeFile(join(dir,'old.txt'),'이전 자료');
  let now=Date.parse('2026-12-04T08:05:00+09:00'),calls=0,got=[];
  const jobs=createEntrustedJobs({clock:()=>now,chooseFolder:async()=>dir,execute:(body,...rest)=>{calls++;got=body.attachmentIds;return result(body,...rest);}});
  const folder=await jobs.choose();const a=await jobs.submit(request({folderId:folder.id,schedule:{kind:'weekdays',time:'08:00',timeZone:'Asia/Seoul'}}));
  assert.equal(a.job.nextRunAt,'2026-12-06T23:00:00.000Z');
  now=Date.parse('2026-12-09T09:00:00+09:00');await jobs.tick();assert.equal(calls,0);
  assert.equal(jobs.list().find(j=>j.id===a.job.id).status,'unchanged');
  jobs.command(a.job.id,'pause');await writeFile(join(dir,'new.txt'),'새 안건');
  now+=86400000;await jobs.tick();assert.equal(calls,0);
  jobs.command(a.job.id,'run');await jobs.tick();assert.equal(calls,1);assert.equal(got.length,1);
  jobs.command(a.job.id,'resume');jobs.command(a.job.id,'run');await jobs.tick();
  assert.equal(calls,1);jobs.command(a.job.id,'cancel');
});
test('recovery reuses a result already committed before the queue acknowledgement',async()=>{
  let n=0;
  const jobs=createEntrustedJobs({execute:()=>{n++;throw Error('unexpected execution');}});
  const entry=await jobs.submit(request({}));
  const db=openStore(),run=db.prepare('SELECT latest FROM entrusted_jobs WHERE id=?').get(entry.job.id).latest;
  const task=result({request:'복구 확인',previousTaskId:entry.task.id},run,{jobId:entry.job.id});
  db.prepare("UPDATE entrusted_runs SET status='running',pid=?,owner='previous',lease=? WHERE id=?").run(process.pid,0,run);
  await jobs.tick();
  const job=jobs.list().find(j=>j.id===entry.job.id);
  assert.equal(job.taskId,task.id);assert.equal(n,0);assert.equal(job.status,'done');
});
test('unknown remote outcome waits for review across reopen and cannot be blindly retried',async()=>{
  let calls=0;
  const jobs=createEntrustedJobs({execute:()=>{calls++;throw Object.assign(Error('원본을 확인해 주세요.'),{code:'ENTRUSTED_REVIEW'});}});
  const a=await jobs.submit(request({}));await jobs.tick();
  assert.equal(jobs.list().find(j=>j.id===a.job.id).status,'review');
  assert.throws(()=>jobs.command(a.job.id,'retry'));await jobs.tick();assert.equal(calls,1);jobs.command(a.job.id,'cancel');
});
test('same local schedule fires once during a repeated DST hour and skips a missing one',()=>{
  const schedule=time=>normalizeSchedule({kind:'daily',time,timeZone:'America/New_York'});
  assert.equal(new Date(nextOccurrence(schedule('02:30'),Date.parse('2026-03-08T05:01Z'))).toISOString(),'2026-03-09T06:30:00.000Z');
  assert.equal(new Date(nextOccurrence(schedule('01:30'),Date.parse('2026-11-01T05:31Z'))).toISOString(),'2026-11-02T06:30:00.000Z');
});
test('normal HTTP registration returns immediately, closed client is not required to finish',async t=>{
  let release;const gate=new Promise(resolve=>{release=resolve;});
  const server=createServer({providers:async()=>[],runWork:async()=>{await gate;return {title:'회의 자료',body:'저장했습니다.',files:[{name:'memo.md',content:'회의 준비'}]};}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{release();return new Promise(resolve=>server.close(resolve));});
  const origin='http://127.0.0.1:'+server.address().port;
  const body=JSON.stringify(request({}));
  const call=(headers={})=>fetch(origin+'/api/entrusted',{method:'POST',headers:{'content-type':'application/json',origin,...headers},body});
  assert.equal((await call({origin:'null'})).status,403);
  const response=await call();assert.equal(response.status,202);const {job,task}=await response.json();
  release();let final;
  for(let i=0;i<80;i++){const {jobs}=await (await fetch(origin+'/api/entrusted')).json();final=jobs.find(j=>j.id===job.id);if(final.status==='done'||final.status==='failed')break;await new Promise(r=>setTimeout(r,50));}
  assert.equal(final.status,'done',final.message);
  const saved=getTask(final.taskId);
  assert.equal(saved.parentId,task.id);assert.equal(saved.entrustedJobId,job.id);assert.equal(saved.artifacts.length,1);
  assert.equal(listTasks().filter(x=>x.parentId===task.id).length,1);
});
