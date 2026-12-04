import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {workRoutes} from '../work-api.mjs';
import {WorkRecovery} from '../work-recovery.mjs';
import {runAgentTeam} from '../team-work.mjs';
import {addTask,getTask,openStore} from '../store.mjs';
import {createEntrustedJobs} from '../entrusted-jobs.mjs';
import {Readable} from 'node:stream';
import {saveUpload} from '../work-files.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const profile=await mkdtemp(join(tmpdir(),'entrusted-executor-'));
process.env.GYEOT_HOME=profile;
test.after(async()=>{openStore().close();await rm(profile,{recursive:true,force:true});});

test('a killed worker reuses a published result and posts one reply in the initial chat',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'entrusted-crash-'));
  try {
    const run=randomUUID(),job=randomUUID();
    const child=`
      import {readFileSync,writeFileSync,appendFileSync,renameSync,existsSync} from 'node:fs';
      import {join} from 'node:path';
      import {addTask,listTasks} from './store.mjs';
      import {workRoutes} from './work-api.mjs';
      const dir=process.env.GYEOT_HOME;
      const load=name=>{const p=join(dir,name);return existsSync(p)?JSON.parse(readFileSync(p,'utf8')):null;};
      const save=(name,v)=>{const path=join(dir,name);writeFileSync(path+'.tmp',JSON.stringify(v));renameSync(path+'.tmp',path);};
      let parent=load('parent');if(!parent) {parent=addTask({provider:'codex',request:'맡기기',title:'맡긴 일',body:'맡긴 일'}).id;save('parent',parent);}
      const handle=workRoutes({date:()=> '2026-12-04',runWork:async()=>{
        appendFileSync(join(dir,'calls'),'x');
        return {title:'회의 문서',body:'요약을 작성했습니다.',files:[{name:'회의 준비.md',content:'# 한 번 만든 문서'}]};
      }});
      const task=await handle.runEntrusted({request:'회의 준비 파일을 만들어 줘',provider:'codex',previousTaskId:parent},process.env.RUN_ID,{
        jobId:process.env.JOB_ID,checkpoint:load('checkpoint'),save:cp=>save('checkpoint',cp),assertActive(){},
        progress(state){
          if(process.env.CRASH==='yes' && state.activity.at(-1)?.label==='결과 파일 생성'){
            if(process.platform==='win32')process.exit(77);else process.kill(process.pid,'SIGKILL');
          }
        }
      });
      console.log(JSON.stringify({id:task.id,parent:task.parentId,files:task.artifacts.map(f=>f.id),count:listTasks().length}));
    `;
    const invoke=crash=>spawnSync(process.execPath,['--no-warnings','--input-type=module','-e',child],{cwd:root,
      env:{...process.env,GYEOT_HOME:dir,RUN_ID:run,JOB_ID:job,CRASH:crash?'yes':'no'},encoding:'utf8',timeout:30000});
    const stopped=invoke(true);assert.ok(stopped.signal==='SIGKILL' || stopped.status===77,stopped.stderr);
    const stableFiles=await readdir(join(dir,'work-files/artifacts'));assert.equal(stableFiles.length,1);
    const resumed=invoke(false);assert.equal(resumed.status,0,resumed.stderr);
    const delivered=JSON.parse(resumed.stdout);
    assert.deepEqual(delivered.files,stableFiles);assert.equal(delivered.parent,JSON.parse(await readFile(join(dir,'parent'),'utf8')));
    const replay=invoke(false);assert.equal(replay.status,0,replay.stderr);
    assert.deepEqual(JSON.parse(replay.stdout),delivered);assert.equal(delivered.count,2);
    assert.equal(await readFile(join(dir,'calls'),'utf8'),'x');
    assert.equal(await readFile(join(dir,'work-files/artifacts',stableFiles[0],'payload'),'utf8'),'# 한 번 만든 문서');
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('an entrusted approval applies only its original chat draft and preserves an uncertain answer for review',async()=>{
  const draft=(transactionId)=>addTask({provider:'codex',request:'시안 편집',title:'변경 확인',body:'기존 → 수정',inputs:[],artifacts:[],
    canvaDraft:{transactionId,designId:'DAexample',title:'테스트',format:null}},{id:randomUUID(),fingerprint:'qa'});
  const one=draft('first'),two=draft('second');
  const calls=[];
  const handle=workRoutes({date:()=> '2026-12-04',runWork:async()=>{throw Error('unexpected AI call');},
    canva:{async finishTextEdit(transaction,action){
      calls.push([transaction,action]);if(transaction==='second')throw Error('connection lost');return {status:'committed'};
    }}});
  const jobs=createEntrustedJobs({execute:handle.runEntrusted});
  const submit=previousTaskId=>jobs.submit({clientRequestId:randomUUID(),provider:'codex',request:'변경 적용해줘',previousTaskId});
  const a=await submit(one.id);await jobs.tick();
  const completed=jobs.list().find(job=>job.id===a.job.id);
  assert.equal(completed.status,'done');assert.equal(getTask(completed.taskId).parentId,a.task.id);
  assert.equal(getTask(one.id).canvaDraft.state,'saved');assert.equal(getTask(two.id).canvaDraft.state,'pending');
  const b=await submit(two.id);await jobs.tick();await jobs.tick();
  assert.equal(jobs.list().find(job=>job.id===b.job.id).status,'review');
  assert.equal(getTask(two.id).canvaDraft.state,'unknown');
  assert.deepEqual(calls,[['first','commit'],['second','commit']]);
});

test('an entrusted run verifies both new digests and the byte counts of older attachments before invoking its model',async()=>{
  const file=await saveUpload(Readable.from(['123456']),'자료.txt',{durable:true});
  const folder=join(profile,'work-files','uploads',file.id);
  const path=join(folder,'payload');
  let models=0;
  const handle=workRoutes({date:()=> '2026-12-04',runWork:async()=>{models++;return {title:'요약',body:'자료 확인'};}});
  const run=()=>handle.runEntrusted({provider:'codex',request:'자료 확인',attachmentIds:[file.id]},randomUUID(),checkpointHooks().options());
  await writeFile(path,'654321');
  await assert.rejects(run(),{code:'ENTRUSTED_REVIEW'});
  const metadata=join(folder,'meta.json');
  const old=JSON.parse(await readFile(metadata));delete old.sha256;await writeFile(metadata,JSON.stringify(old));
  await writeFile(path,'12');
  await assert.rejects(run(),{code:'ENTRUSTED_REVIEW'});
  assert.equal(models,0);await writeFile(path,'123456');await run();assert.equal(models,1);
});

test('EasyCut dispatch resumes before sending and is never sent twice when its acknowledgement is interrupted',async()=>{
  let opens=0;
  const handle=workRoutes({date:()=> '2026-12-04',runWork:async()=>{throw Error('unexpected model call');},
    openEasyCut:async()=>{opens++;return {opened:true,name:'자료.mp4'};}});
  const body={provider:'codex',request:'EasyCut에서 열어줘'};
  const ready={...body,title:'영상',body:'편집용 영상',inputs:[{id:randomUUID(),kind:'video',name:'자료.mp4'}],artifacts:[],activity:[],issues:[]};
  const id=randomUUID();let saved={ready};
  const hooks=()=>({checkpoint:saved,save(cp){saved=structuredClone(cp);},assertActive(){}});
  const a=await handle.runEntrusted(body,id,hooks());
  assert.match(a.easyCutNotice,/자료\.mp4/);assert.equal(getTask(a.id).easyCutNotice,a.easyCutNotice);
  await handle.runEntrusted(body,id,hooks());assert.equal(opens,1);
  const interrupted=randomUUID();saved={ready};
  await assert.rejects(handle.runEntrusted(body,interrupted,{...hooks(),save(cp){
    if(cp.easyCutNotice)throw Error('power');saved=structuredClone(cp);
  }}),/power/);
  assert.equal(opens,2);
  const b=await handle.runEntrusted(body,interrupted,hooks());
  assert.match(b.easyCutNotice,/EasyCut 창을 확인/);assert.equal(opens,2);
});

function checkpointHooks() {
  let latest=null;
  return {options:()=>({checkpoint:latest,assertActive(){},save:cp=>{latest=structuredClone(cp);}}),read:()=>latest};
}
test('uncertain remote edits require review and are never sent a second time',async()=>{
  const hooks=checkpointHooks();let edits=0;
  const canva={prepareTextEdit:async()=>{edits++;throw Error('connection lost');}};
  const handle=workRoutes({date:()=> '2026-12-04',canva,runWork:ctx=>ctx.canva.prepareTextEdit('qa',{})});
  const body={provider:'codex',request:'Canva 문구 변경'},id=randomUUID();
  for(let i=0;i<2;i++) await assert.rejects(handle.runEntrusted(body,id,hooks.options()),{code:'ENTRUSTED_REVIEW'});
  assert.equal(edits,1);assert.match(hooks.read().effect,/Canva/);
});

test('a ready reply is recovered without a second model call, and a changed output is held for inspection',async()=>{
  const hooks=checkpointHooks(),runId=randomUUID();
  const handle=workRoutes({date:()=> '2026-12-04',runWork:async()=>({title:'요약',body:'내용',files:[{name:'자료.md',content:'결과'}]})});
  const regular=hooks.options();
  const body={provider:'codex',request:'자료 작성'};
  await assert.rejects(handle.runEntrusted(body,runId,{...regular,save(cp){regular.save(cp);if(cp.ready)throw Error('stopped');}}),/stopped/);
  const ready=hooks.read().ready;
  assert.equal(ready.artifacts.length,1);
  const file=join(profile,'work-files/artifacts',ready.artifacts[0].id,'payload');
  await writeFile(file,'교체');
  await assert.rejects(handle.runEntrusted(body,runId,hooks.options()),{code:'ENTRUSTED_REVIEW'});
  await writeFile(file,'결과');
  const restored=await handle.runEntrusted(body,runId,hooks.options());
  assert.equal(getTask(restored.id).artifacts[0].id,ready.artifacts[0].id);
});

test('a saved team handoff survives restart before the next independent agent finishes',async()=>{
  const hooks=checkpointHooks();
  const members=[{provider:'codex',model:''},{provider:'claude',model:''}];
  const assignments=[{agentIndex:0,assignment:'자료 수집',dependsOn:[]},{agentIndex:1,assignment:'자료 검토',dependsOn:[0]}];
  const calls=[0,0];let plans=0;
  const askLead=async()=>{plans++;return {assignments};};
  const askMember=async(_member,_rules,input)=>{
    calls[input.agentIndex]++;return {deliverable:'자료 결과',files:[]};
  };
  const runId=randomUUID(),options=hooks.options();
  const interrupted=new WorkRecovery(runId,{...options,save(cp){
    if(cp.teamWork?.member1)throw Error('lost lease');
    options.save(cp);
  }});
  const run=recovery=>runAgentTeam({members,request:'자료 검토',recovery},askLead,askMember);
  await assert.rejects(run(interrupted),/lost lease/);
  const result=await run(new WorkRecovery(runId,hooks.options()));
  assert.equal(plans,1);assert.deepEqual(calls,[1,2]);assert.equal(result.contributions.length,2);
});
