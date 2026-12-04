import assert from 'node:assert/strict';
import test from 'node:test';
import {runAgentTeam} from '../team-work.mjs';

const members = [{provider:'codex',model:'gpt-unit'},{provider:'claude',model:'sonnet'},{provider:'claude',model:'opus'}];
const request = '한글 안내와 기능 코드를 만들고 인터페이스 일치 여부를 검토해 줘.';
const item = (agentIndex,assignment,dependsOn=[]) => ({agentIndex,assignment,dependsOn});
const handled = (deliverable,files=[]) => ({deliverable,files});
const file = (name,content) => ({name,content});

test('실제 멤버별 역할을 한 번 배정하고 독립 작업을 병렬로 수행한 후 완성 파일을 다음 작업자에게 전달한다',async()=>{
  const plan = [item(2,'검토 증거를 정리',[1]),item(0,'한국어 안내와 예시'),item(1,'재사용 함수 작성')];
  const stages=[], started=[];
  const leadRelease=Promise.withResolvers();
  const dependentDone=Promise.withResolvers();
  const engine=runAgentTeam({members,request,context:{workspaceSkills:[{id:'code'}],googleEvidence:{summary:'모의 일정'}},onStage:s=>stages.push(s)},
    async (rules,payload,shape)=>{
      assert.ok(shape.properties.assignments);assert.match(rules,/역할/);
      assert.deepEqual(payload.members.map(m=>m.agentIndex),[0,1,2]);
      assert.equal(payload.request,request);
      return {assignments:plan};
    },
    async (member,rules,payload,shape)=>{
      assert.ok(shape.properties.deliverable && shape.properties.files);assert.match(rules,/실제 전체/);
      assert.deepEqual(member,members[payload.agentIndex]);
      assert.deepEqual(payload.workspaceSkills,[{id:'code'}]);assert.equal(payload.googleEvidence.summary,'모의 일정');
      started.push(payload.agentIndex);
      if(payload.agentIndex===0) {
        assert.equal(payload.role,'lead');await leadRelease.promise;return handled('슬라이드 안내 초안');
      }
      if(payload.agentIndex===1) {
        assert.equal(payload.role,'member');
        return handled('beta 함수 작성',[file('feature.js','export const beta=2;')]);
      }
      assert.equal(payload.dependencies.length,1);
      assert.deepEqual(payload.dependencies[0],{agentIndex:1,assignment:plan[2].assignment,status:'done',
        deliverable:'beta 함수 작성',files:[file('feature.js','export const beta=2;')]});
      dependentDone.resolve();return handled('beta export를 안내와 맞춰야 한다.');
    });
  // Index 2 depends only on index 1. It must start even while the coordinator is still doing its own assignment.
  let timer;
  try {
    const deadline = new Promise((_,reject) => {
      timer=setTimeout(()=>reject(Error('dependent task blocked by unrelated member')),1500);
    });
    await Promise.race([dependentDone.promise,deadline]);
  } finally { clearTimeout(timer); leadRelease.resolve(); }
  const result=await engine;
  assert.deepEqual(started,[0,1,2]);
  assert.deepEqual(result.team.map(x=>x.role),['lead','member','member']);
  assert.ok(result.team.every(x=>x.status==='done'));
  assert.deepEqual(result.contributions.map(x=>x.agentIndex),[0,1,2]);assert.deepEqual(result.issues,[]);
  assert.equal(stages.at(0).phase,'team-plan');
  assert.equal(stages.at(1).phase,'team-assigned');
  assert.deepEqual(stages.at(1).team.map(row=>row.status),['waiting','waiting','waiting']);
  assert.deepEqual(stages.at(1).team.map(row=>row.assignment),[plan[1].assignment,plan[2].assignment,plan[0].assignment]);
  assert.deepEqual(stages.filter(x=>x.phase==='team-work').map(x=>[x.agentIndex,x.status]),[[0,'running'],[1,'running'],[2,'running']]);
  const finished=stages.filter(x=>x.phase==='team-member-finished').sort((a,b)=>a.agentIndex-b.agentIndex);
  assert.deepEqual(finished.map(x=>[x.agentIndex,x.status]),[[0,'done'],[1,'done'],[2,'done']]);
  assert.equal(stages.at(-1).phase,'team-merge');
});

test('실패한 선행 작업의 이름만 전달하고 나머지 담당자의 실제 결과를 보존한다',async()=>{
  const plan=[item(0,'기획 원고 제공'),item(1,'원고 의존 문서와 가능한 표지 작성',[0])];
  let failCalls=0; const stages=[];
  const result=await runAgentTeam({members:members.slice(0,2),request,onStage:s=>stages.push(s)},async()=>({assignments:plan}),async (_member,_rules,data)=>{
    if(!data.agentIndex){failCalls++;throw Error('credential contents from provider');}
    assert.deepEqual(data.dependencies,[{agentIndex:0,assignment:'기획 원고 제공',status:'failed'}]);
    return handled('제공된 요청을 기반으로 표지만 작성했습니다.',[file('표지.md','# 제목')]);
  });
  assert.deepEqual(stages.filter(x=>x.phase==='team-member-finished').map(x=>x.status),['failed','done']);
  assert.equal(failCalls,1);assert.deepEqual(result.team.map(x=>x.status),['failed','done']);
  assert.equal(result.contributions[0].agentIndex,1);assert.equal(result.issues.length,1);
  assert.match(result.issues[0],/기획 원고/);assert.doesNotMatch(result.issues[0],/credential/);
});

test('계획에 순환, 중복, 누락 또는 잘못된 의존성이 있으면 조율 모델에게 한 번만 재배정시킨다',async()=>{
  const valid=[item(0,'코드'),item(1,'검토',[0])];
  const invalid=[
    [item(0,'A',[1]),item(1,'B',[0])],
    [item(0,'A'),item(0,'B')],
    [item(0,'누락')],
    [item(0,'A'),item(1,'B',[1])],
    [item(0,'A'),item(1,'B',[0,0])],
    [item(0,'A'),item(1,' A ')],
    [item(0,'A'),item(1,'B',[3])],
  ];
  for (const bad of invalid) {
    const calls=[];let n=0;
    const result=await runAgentTeam({members:members.slice(0,2),request},async(_r,payload)=>{
      calls.push(payload.planCorrection);return {assignments:payload.planCorrection ? valid : bad};
    },async()=>{n++;return handled('실제 완성한 부분');});
    assert.equal(n,2);assert.deepEqual(result.issues,[]);assert.equal(calls.length,2);assert.ok(calls[1]);
  }
  let planned=0;
  await assert.rejects(runAgentTeam({members:members.slice(0,2),request},async()=>{planned++;return {assignments:[]};},()=>assert.fail('배정 실패 후 작업 실행')),/배정을 확인하지/);
  assert.equal(planned,2);
});

test('실제 산출물이 없는 작업자나 잘못된 파일 응답은 완료로 기록하지 않는다',async()=>{
  const lead=async()=>({assignments:[item(0,'문서 작성'),item(1,'파일 작성')]});
  const run=work=>runAgentTeam({members:members.slice(0,2),request},lead,work);
  await assert.rejects(run(async()=>handled('')),/팀원 모두/);
  const result=await run(async(_member,_rules,task)=>task.agentIndex ? handled('결과',[file('../잘못된.md','예제')]) : handled('완성 안내'));
  assert.deepEqual(result.team.map(x=>x.status),['done','failed']);assert.equal(result.contributions.length,1);
});

test('동일한 제공자와 모델의 팀원도 별도로 과제를 수행해 선행 결과를 인계한다', async () => {
  const model = {provider:'claude', model:'sonnet'};
  const team = [{...model}, {...model}];
  const assignments = [item(0, '초안 작성'), item(1, '초안 검토', [0])];
  const calls = [];
  const finished = [];
  const result = await runAgentTeam({
    members:team, request:'행사 안내문을 작성하고 검토해 줘.',
    onStage:stage => { if (stage.phase === 'team-member-finished') finished.push([stage.agentIndex, stage.status]); },
  }, async (_rules, payload) => {
    assert.deepEqual(payload.members.map(m => [m.provider, m.model, m.agentIndex]), [
      ['claude','sonnet',0], ['claude','sonnet',1],
    ]);
    return {assignments};
  }, async (member, _rules, payload) => {
    calls.push({member, index:payload.agentIndex, assignment:payload.assignment, dependencies:payload.dependencies});
    return payload.agentIndex === 0 ? handled('접수는 오후 세 시까지입니다.') : handled('접수 마감 시간을 확인했습니다.');
  });

  assert.deepEqual(calls, [
    {member:model, index:0, assignment:'초안 작성', dependencies:[]},
    {member:model, index:1, assignment:'초안 검토', dependencies:[
      {agentIndex:0, assignment:'초안 작성', status:'done', deliverable:'접수는 오후 세 시까지입니다.', files:[]},
    ]},
  ]);
  assert.deepEqual(result.contributions.map(c => [c.agentIndex, c.assignment]), [[0,'초안 작성'], [1,'초안 검토']]);
  assert.deepEqual(result.team.map(m => [m.role, m.status]), [['lead','done'], ['member','done']]);
  assert.deepEqual(finished, [[0,'done'], [1,'done']]);
  assert.deepEqual(result.issues, []);
});
