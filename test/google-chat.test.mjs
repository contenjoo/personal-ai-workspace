import test from 'node:test';
import assert from 'node:assert/strict';
import {createWorkPlan} from '../work-plan.mjs';
import {InputError} from '../store.mjs';

const base = {
  request:'이번 주 일정 알려줘', today:'2026-12-02', preferences:'private preference',
  inputs:[{id:'id',name:'memo.txt',kind:'text',text:'private attachment'}],
  previous:[{request:'어제 정리',body:'private past result'}],
};
const drive = {query:'제안서',limit:4};
const calendar = {query:'',limit:10,startDate:'2026-11-30',endDate:'2026-12-07'};
const driveRow = {title:'봄 제안서',url:'https://docs.google.com/document/d/demo/edit',modifiedTime:'2026-12-01T02:30:00Z',privateField:'not for model'};
const eventRow = {title:'교육 일정',url:'https://calendar.google.com/calendar/event?eid=demo',start:'2026-12-01',end:'2026-12-03',allDay:true};
const intent = extra => ({output:'list',drive:null,calendar:null,limitation:'none', ...extra});
const raw = (extra={}) => ({title:'결과',body:'작성했습니다.',files:[],videos:[],jobs:[],...extra});
const core = ({title,body,event}) => ({title,body,event});
const google = () => ({
  status:() => ({connected:true,drive:true,calendar:true}),
  searchDrive:async () => ({items:[driveRow],truncated:false}),
  listEvents:async () => ({items:[eventRow],truncated:false}),
});
const noResearch = () => { throw Error('Unexpected public web lookup'); };

test('personal calendar request queries actual events and returns exclusive all-day range and original link', async () => {
  const connector = google();
  let queries = 0, reads = 0;
  connector.listEvents = async params => {
    reads++;
    assert.equal(params.startDate,'2026-11-30');
    assert.equal(params.endDate,'2026-12-07');
    assert.equal(params.timeZone,Intl.DateTimeFormat().resolvedOptions().timeZone);
    return {items:[eventRow],truncated:true};
  };
  const plan = await createWorkPlan({...base,google:connector}, async (_, input) => {
    queries++;
    assert.deepEqual(Object.keys(input).sort(),['request','timeZone','today']);
    return intent({calendar});
  },core,noResearch);
  assert.equal(queries,1);
  assert.equal(reads,1);
  assert.match(plan.body,/2026-12-01 ~ 2026-12-02 종일/);
  assert.match(plan.body,/일부 결과/);
  assert.deepEqual(plan.sources,[{title:eventRow.title,url:eventRow.url}]);
  assert.equal(plan.event,undefined);
});

test('Drive and Calendar supply bounded metadata for authoring without public research', async () => {
  const connector = google();
  connector.searchDrive = async () => ({items:[driveRow,{...driveRow,title:'another',url:'https://example.org/not-google'}], truncated:false});
  let calls = 0;
  const plan = await createWorkPlan({...base,request:'드라이브 제안서와 일정을 합쳐 워드로 만들어줘',google:connector}, async (_,input) => {
    calls++;
    if (!input.googleEvidence) return intent({drive,calendar,output:'compose'});
    assert.equal(input.googleEvidence.drive.items[0].title,driveRow.title);
    assert.equal(input.googleEvidence.calendar.items[0].title,eventRow.title);
    assert.equal(input.googleEvidence.drive.items[1].url,'');
    assert.ok(!JSON.stringify(input.googleEvidence).includes('not for model'));
    return raw({files:[{name:'요약.docx',content:'# 업무 목록'}],researchTopic:'should never run'});
  },core,noResearch);
  assert.equal(calls,2);
  assert.equal(plan.files[0].name,'요약.docx');
  assert.deepEqual(plan.sources,[{title:driveRow.title,url:driveRow.url},{title:eventRow.title,url:eventRow.url}]);
});

test('missing, partial, and revoked Google permissions do not produce invented data', async () => {
  const connector = google();
  connector.status = () => ({connected:true,drive:false,calendar:true});
  connector.searchDrive = () => {throw Error('must not call service');};
  let plan = await createWorkPlan({...base,google:connector}, async () => intent({drive,calendar}), core,noResearch);
  assert.match(plan.body,/커넥트/);
  assert.match(plan.body,/교육 일정/);
  assert.equal(plan.sources.length,1);
  connector.listEvents = async () => { throw new InputError('Google 인증이 만료되었습니다.'); };
  await assert.rejects(createWorkPlan({...base,google:connector},async () => intent({calendar}),core,noResearch),/만료되었습니다/);
  connector.status = () => ({connected:false});
  await assert.rejects(createWorkPlan({...base,google:connector},async () => intent({drive}),core,noResearch),/커넥트/);
});

test('unrelated drafting uses original path, service how-to and local scheduling never read personal data', async () => {
  const connector = {status:() => assert.fail('no account lookup')};
  let calls = 0;
  await createWorkPlan({...base,google:connector,request:'강의 자료 만들어줘'},async () => {calls++; return raw();},core);
  assert.equal(calls,1);
  for (const request of ['구글 캘린더 API 사용법','일정표 초안 만들어줘']) {
    const result = await createWorkPlan({...base,request,google:connector},async (_,input,shape) =>
      shape.properties.limitation ? intent({}) : raw(),core);
    assert.equal(result.title,'결과');
  }
  let lookup = await createWorkPlan({...base,request:'드라이브에 파일 올려줘',google:connector},async () =>
    intent({limitation:'write',output:'compose'}),core,noResearch);
  assert.match(lookup.body,/읽기 전용/);
  assert.deepEqual(lookup.files,[]);
});

test('file content request returns actual search matches and asks for the attachment',async () => {
  const connector = google();
  const result = await createWorkPlan({...base,request:'드라이브 제안서 본문 요약해줘',google:connector},async () =>
    intent({drive,output:'compose',limitation:'contents'}),core,noResearch);
  assert.match(result.body,/봄 제안서/);
  assert.match(result.body,/첨부/);
  assert.equal(result.sources.length,1);
});

test('calendar follow-up takes previous request only and empty results stay empty',async () => {
  const connector = google();
  connector.listEvents = async () => ({items:[],truncated:false});
  const result = await createWorkPlan({...base,request:'그럼 다음 주는?',previous:[{request:'오늘 일정 있어?',body:'sensitive'}],google:connector},async (_,input) => {
    assert.equal(input.priorRequest,'오늘 일정 있어?');
    assert.ok(!JSON.stringify(input).includes('sensitive'));
    return intent({calendar:{...calendar,startDate:'2026-12-07',endDate:'2026-12-14'}});
  },core,noResearch);
  assert.match(result.body,/2026-12-07 ~ 2026-12-13/);
  assert.match(result.body,/없습니다/);
  assert.deepEqual(result.sources,[]);
});
