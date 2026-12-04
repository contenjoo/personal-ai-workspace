import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {createSurfaceManager, requestedSurface, surfaceReference} from '../surface-agent.mjs';

test('요청한 공개 웹 주소, 명시한 화면과 기존 커넥터를 구분한다', () => {
  assert.deepEqual(requestedSurface('https://example.org를 읽어 줘'), {kind:'browser',urls:['https://example.org']});
  assert.equal(requestedSurface('https://joo.show/gallery에서 가이드를 찾아 줘'), undefined);
  assert.equal(requestedSurface('브라우저에서 쓸 타이머를 HTML 파일로 만들어 줘'), undefined);
  assert.equal(requestedSurface('Mac 앱 창의 재생 버튼을 눌러 줘').kind, 'mac');
  assert.throws(() => surfaceReference({kind:'browser',id:'expired'}));
});

function browserFixture() {
  const id=randomUUID();
  const pages=[
    {title:'안내',url:'https://example.com/',text:'참고 문서',links:[{ref:'link-1',label:'더 보기'}]},
    {title:'참고 문서',url:'https://example.org/doc',text:'도착한 본문',links:[]},
  ];
  const calls=[];
  let revision=0;
  const browser={
    async start() {return {id};},
    async get() {return {mode:'agent',revision};},
    async observe() {return {...pages[revision],revision};},
    async act(session,action) {
      assert.equal(session,id);
      assert.equal(action.revision,revision);
      calls.push(action);
      revision++;
    },
  };
  return {browser,id,calls};
}

test('담당자가 클릭한 실제 관찰을 다음 팀원과 출처 목록에 이어 준다', async () => {
  const {browser,id,calls}=browserFixture();
  const manager=createSurfaceManager({browser});
  const events=[];
  const session=await manager.acquire('https://example.com/을 열어 줘',undefined,randomUUID(),(_,label)=>events.push(label));
  await assert.rejects(manager.acquire('현재 자료를 읽어 줘',{kind:'browser',id},randomUUID(),()=>{}),/진행 중/);
  const [first,second]=await Promise.all([
    session.run({index:0,assignment:'문서 찾기',ask:async (_rules,{screen})=>
      screen.links.length ? {action:'click',ref:screen.links[0].ref} : {action:'finish'}}),
    session.run({index:1,assignment:'문서 검토',ask:async (_rules,{screen})=>{
      assert.equal(screen.text,'도착한 본문');
      return {action:'finish'};
    }}),
  ]);
  assert.deepEqual(calls,[{action:'click',ref:'link-1',revision:0}]);
  assert.equal(first.observations.length,2);
  assert.equal(second.observations[0].url,'https://example.org/doc');
  assert.ok(events.includes('링크 열기 · 더 보기'));
  assert.equal(session.sources.size,2);
  assert.equal(session.issues.size,0);
  session.close();
  (await manager.acquire('읽어 줘',{kind:'browser',id},randomUUID(),()=>{})).close();
});

test('모델이 화면에 없는 링크를 골랐을 때 클릭 없이 사용자에게 이유를 남긴다', async () => {
  const {browser,calls}=browserFixture();
  const session=await createSurfaceManager({browser}).acquire('브라우저에서 페이지를 열어 줘',undefined,randomUUID(),()=>{});
  const result=await session.run({index:0,assignment:'자료 찾기',ask:async()=>({action:'click',ref:'other'})});
  assert.equal(calls.length,0);
  assert.match(result.issue,/화면에서 확인/);
  assert.deepEqual([...session.issues],[result.issue]);
  session.close();
});

test('사용자가 Mac 창을 고르기 전에는 Mac 작업을 시작하지 않는다', async () => {
  const manager=createSurfaceManager({});
  await assert.rejects(manager.acquire('맥 앱 창을 눌러 줘',undefined,randomUUID(),()=>{}),/창을 선택/);
});

test('Mac 화면을 다시 인계받으면 도착이 늦은 모델 응답을 버리고 현재 창을 다시 읽는다', async () => {
  const id=randomUUID();
  let revision=0;
  const mac={
    async status() {return {session:{id,owner:'agent',revision}};},
    async observe() {return {revision,title:'검증 창',app:'검증',text:revision ? '새로운 상태' : '이전 상태'};},
  };
  const session=await createSurfaceManager({mac}).acquire('현재 창을 읽어 줘',{kind:'mac',id},randomUUID(),()=>{});
  const reads=[];
  const evidence=await session.run({index:0,assignment:'자료 읽기',ask:async (_rules,{screen})=>{
    reads.push(screen.text);
    if (!revision) revision++; // The user took over and handed back the window during inference.
    return {action:'finish'};
  }});
  assert.deepEqual(reads,['이전 상태','새로운 상태']);
  assert.equal(evidence.observations.at(-1).text,'새로운 상태');
  session.close();
});
