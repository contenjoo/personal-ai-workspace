import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createServer} from '../server.mjs';
import {runAgentTeam} from '../team-work.mjs';
import {excerpt,fileExcerpt} from '../work-activity.mjs';

test('활동 발췌에는 작업용 텍스트의 첫 다섯 줄만 넣고 비밀·파일 경로·이진 자료를 제외한다',()=>{
  const sample=(name,content)=>fileExcerpt([{name,content}]);
  assert.deepEqual(sample('예시.js','function greet() {\n  return "안녕";\n}\n// 4\n// 5\n// 6'),{name:'예시.js',text:'function greet() {\n  return "안녕";\n}\n// 4\n// 5'});
  for (const name of ['keys.pem','credentials.json','/tmp/plain.ts','.env.json','x.mp4']) assert.equal(sample(name,'비공개'),undefined);
  assert.equal(sample('bad.md','header\n-----BEGIN PRIVATE KEY-----\n123'),undefined);
  assert.equal(sample('analysis.md','<think>private</think>'),undefined);
  const sampleText=sample('notes.md','data\u202e\n{"access_token":"private-token"}\nAuthorization: Bearer private-bearer').text;
  assert.doesNotMatch(sampleText,/private-token|private-bearer|\u202e/);
  assert.ok(excerpt('가'.repeat(400)).length<=240);
  assert.ok(sample('doc.md',Array(8).fill('긴'.repeat(400)).join('\n')).text.length<=400);
});

test('Word와 PowerPoint의 작성된 Markdown만 활동에 발췌한다',()=>{
  const markdown='# 교실 워크숍\n\n- 대상은 교사입니다.\n- 노트북을 준비해 주세요.';
  for (const name of ['워크숍.docx','워크숍.pptx']) {
    const take=content=>fileExcerpt([{name,content}],{authoredDocument:true});
    assert.deepEqual(take(markdown),{name,text:markdown});
    assert.equal(fileExcerpt([{name,content:markdown}]),undefined);
    for (const bytes of [Buffer.from([80,75,3,4]),'PK\u0003\u0004evil','UEsDBAoAAAAMA','data:application/octet-stream;base64,UEsDBAo=']) {
      assert.equal(take(bytes),undefined);
    }
    assert.doesNotMatch(take(markdown+'\naccess_token=exampleSecret').text,/exampleSecret/);
  }
});

test('들어온 요청의 실제 단계·선행 전달·취합·파일을 기록하고 재조회·재시작·실패에도 올바른 상태를 보여준다',async t=>{
  const root=await mkdtemp(join(tmpdir(),'work-observed-'));
  process.env.GYEOT_HOME=root;
  const handoff=Promise.withResolvers();
  const resume=Promise.withResolvers();
  const servers=[];
  const members=[{provider:'codex',model:'gpt-test'},{provider:'claude',model:'sonnet'}];
  const code='export function hi() {\n  return "안녕";\n}';
  let calls=0;
  const launch=async()=>{
    const server=createServer({providers:async()=>[],runWork:async context=>{
      calls++;
      const broken=context.request==='실패 확인';
      const {team}=await runAgentTeam(context,async()=>({assignments:[
        {agentIndex:0,assignment:'작성된 함수를 검토해 안내 작성',dependsOn:[1]},
        {agentIndex:1,assignment:'인사 함수 구현',dependsOn:[]},
      ]}),async (_member,_rules,input)=>{
        if (broken) throw Error('provider-private-output');
        if (input.agentIndex===1) return {deliverable:'함수를 구현했습니다.',files:[{name:'hello.js',content:code}]};
        handoff.resolve();
        await resume.promise;
        return {deliverable:'함수 반환 문자열을 확인했습니다.',files:[]};
      });
      return {team,title:'인사',body:'인사 함수를 완성했습니다.',files:[{name:'hello.js',content:code}]};
    }});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    servers.push(server);
    return 'http://127.0.0.1:'+server.address().port;
  };
  t.after(async()=>{resume.resolve();await Promise.all(servers.map(s=>new Promise(r=>s.close(r))));await rm(root,{recursive:true,force:true});});
  let origin=await launch();
  const post=(request,clientRequestId)=>fetch(origin+'/api/work',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({request,models:members,clientRequestId})});
  const status=async id=>(await fetch(origin+'/api/work-status/'+id)).json();
  const id=randomUUID();
  const request='함수와 안내를 만들어줘';
  const started=post(request,id);
  await handoff.promise;
  const running=await status(id);
  assert.deepEqual(running.team.map(m=>m.dependsOn),[[1],[]]);
  assert.deepEqual(running.team.map(m=>m.status),['running','done']);
  const transfer=running.activity.find(e=>e.kind==='handoff');
  assert.deepEqual([transfer.from,transfer.to,transfer.preview,transfer.files],[1,0,'함수를 구현했습니다.',['hello.js']]);
  assert.deepEqual(transfer.excerpt,{name:'hello.js',text:code});
  const starts=running.activity.filter(e=>e.kind==='work');
  assert.ok(starts[0].seq<transfer.seq && transfer.seq<starts[1].seq);
  resume.resolve();
  const reply=await started;
  assert.equal(reply.status,201);
  const task=await reply.json();
  assert.deepEqual(task.activity.map(e=>e.seq),task.activity.map((_,i)=>i+1));
  assert.ok(task.activity.every(e=>Number.isFinite(Date.parse(e.at))));
  assert.equal(task.activity[0].kind,'request');
  assert.deepEqual(task.activity.find(e=>e.kind==='artifact').excerpt,{name:'hello.js',text:code});
  assert.equal(task.activity.at(-1).kind,'done');
  const finished=await status(id);
  assert.equal(finished.taskId,task.id);
  assert.deepEqual(finished.activity,task.activity);
  origin=await launch(); // fresh router, no prior in-memory jobs
  const restored=await status(id);
  assert.equal(restored.taskId,task.id);
  assert.deepEqual(restored.activity,task.activity);
  const recovered=await post(request,id);
  assert.equal(recovered.status,200);
  assert.deepEqual((await recovered.json()).activity,task.activity);
  assert.equal(calls,1);
  const brokenId=randomUUID();
  const failure=await post('실패 확인',brokenId);
  assert.equal(failure.status,502);
  const body=await failure.json();
  assert.equal(body.activity.at(-1).kind,'failed');
  assert.ok(!body.activity.some(e=>e.kind==='handoff'));
  assert.ok(!JSON.stringify(body.activity).includes('provider-private-output'));
  assert.deepEqual((await status(brokenId)).activity,body.activity);
});
