import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkPlan } from '../work-plan.mjs';

const remote = {repository: 'example/public-layout', skill: 'layout', name: 'Layout', installs: 53};
const local = {id: 'code', name: '코드 작성', description: '일반 코드 작성', instructions: '의미 있는 이름을 쓴다.', references: []};
const specialized = {id: remote.skill, name: '레이아웃', source: 'project', description: '조판 전문 지침', instructions: '단위를 pt로 명시한다.', references: []};
const request = 'Typst에서 안내문의 본문 폭을 고정하는 코드를 알려줘. 프로젝트명: Boreal, 이메일 north@acme.example';
const args = {request, today: '2026-12-02', inputs: [{kind: 'text', name: 'Cedar-계약.txt', text: '내용 비공개'}, {kind: 'image', name: 'client-aurora.svg'}, {kind: 'text', name: 'video-report.txt'}]};
const result = {title: '조판 예시', body: '작업을 마쳤습니다.', files: [], videos: [], jobs: [], event: null};
const normalize = ({title, body}) => ({title, body});

async function run({keywords = ['typst'], localIds = ['code'], active = [local], hits = [remote],
  index = 0, publicTopic = true, specialty = [], specialistId = null, installError = false, loadError = false, searchError = false} = {}) {
  const entries = new Map(active.map(s => [s.id, s]));
  const calls = {queries: [], rankings: [], audits: [], installs: [], stages: [], authoring: []};
  const skillCatalog = {
    list: async () => [...entries.values()],
    load: async ids => ids.map(id => {
      if (id === specialized.id && loadError) throw Error('read');
      return entries.get(id);
    }),
  };
  async function searchPublicSkills(query) {
    calls.queries.push(query);
    if (searchError) throw Error('network');
    return hits;
  }
  async function installSkill(coords) {
    calls.installs.push(coords);
    if (installError) throw Error('source conflict');
    entries.set(specialized.id, specialized);
    return coords.skill;
  }
  const plan = await createWorkPlan({...args, skillCatalog, searchPublicSkills, installSkill, onStage: stage => calls.stages.push(stage)},
    async (rules, input, schema) => {
      if (input.catalog) {
        assert.ok(schema.required.includes('lookupKeywords'));
        return {skillIds: localIds, publicResearchRequested: false, specialtyKeywords: specialty, specialistSkillId: specialistId, lookupKeywords: keywords};
      }
      if (input.topicKeywords) {
        assert.deepEqual(Object.keys(input), ['topicKeywords']);
        calls.audits.push(input);
        return {publicTopic};
      }
      if (input.candidates) {
        calls.rankings.push(input.candidates);
        return {selectedIndex: index, repository: 'invented/not-in-results', skill: 'instead'};
      }
      calls.authoring.push(input);
      assert.equal(input.request, request);
      const used = input.workspaceSkills || [];
      return {...result, body: used.map(s => s.instructions).join('\n') || result.body, appliedSkillIds: used.map(s => s.id)};
    }, normalize);
  return {plan, calls};
}

test('일반 로컬 스킬에 부족한 전문 절차를 같은 요청에서 검색·설치해 원문 지침으로 답한다', async () => {
  const {plan, calls} = await run();
  assert.deepEqual(calls.queries, ['typst']);
  assert.deepEqual(calls.audits, [{topicKeywords: ['typst']}]);
  assert.equal(calls.rankings[0][0].installs, 53);
  assert.deepEqual(calls.installs, [{repository: remote.repository, skill: remote.skill}]);
  assert.deepEqual(calls.stages.map(s => s.phase), ['skill-search', 'skill-install', 'skills']);
  assert.deepEqual(plan.skills.map(s => s.id), ['code', 'layout']);
  assert.match(plan.body, /단위를 pt/);
  assert.deepEqual(plan.skillDiscovery, {status: 'installed', repository: remote.repository, skill: remote.skill});
});

test('로컬 스킬로 충분한 요청이나 인사는 공개 검색을 하지 않는다', async () => {
  for (const localIds of [[], ['code']]) {
    const {plan, calls} = await run({keywords: [], localIds});
    assert.equal(plan.skillDiscovery, undefined);
    assert.deepEqual(calls.queries, []);
    assert.equal(calls.authoring.length, 1);
  }
});

test('빈 로컬 설치 목록에서도 처음 보는 공개 도구의 스킬을 찾는다', async () => {
  const {plan, calls} = await run({keywords: ['pandoc','layout'], localIds: [], active: []});
  assert.deepEqual(calls.audits, [{topicKeywords: ['pandoc','layout']}]);
  assert.deepEqual(calls.queries, ['pandoc layout']);
  assert.deepEqual(plan.skills.map(s => s.id), ['layout']);
});

test('이메일 조각·파일명·프로젝트명·임의 내부 이름·문장·경로·코드는 외부에 보내지 않는다', async () => {
  for (const keywords of [['north'],['acme'],['cedar'],['boreal'],['norellan'],['my whole private sentence'],['/etc/notes'],['abc12345']]) {
    const {plan, calls} = await run({keywords, publicTopic: keywords[0] !== 'norellan'});
    assert.deepEqual(calls.queries, [], keywords.join(' '));
    assert.equal(calls.installs.length, 0);
    assert.equal(calls.authoring.length, 1);
    assert.deepEqual(plan.skillDiscovery, {status: 'query-withheld'});
  }
});

test('검색·후보·설치·설치 후 읽기 실패는 기존 스킬로 마무리하고 실제 단계만 기록한다', async () => {
  for (const [scenario, expected] of [
    [{hits: []}, 'no-match'], [{index: -1}, 'no-match'], [{index: 42}, 'selection-failed'],
    [{searchError: true}, 'search-failed'], [{installError: true}, 'install-failed'], [{loadError: true}, 'load-failed'],
  ]) {
    const {plan, calls} = await run(scenario);
    assert.equal(plan.skillDiscovery.status, expected);
    assert.deepEqual(plan.skills.map(s => s.id), ['code']);
    assert.equal(calls.authoring.length, 1);
    assert.equal(calls.installs.length, ['install-failed','load-failed'].includes(expected) ? 1 : 0);
  }
});

test('카탈로그에 같은 이름이 있어도 설치기가 원격 출처 일치를 확인할 때만 기존 설치로 표시한다', async () => {
  const active = [local, specialized];
  const {plan, calls} = await run({active});
  assert.equal(calls.installs.length, 1);
  assert.equal(plan.skillDiscovery.status, 'already-installed');
  const conflict = await run({active, installError: true});
  assert.equal(conflict.plan.skillDiscovery.status, 'install-failed');
  assert.ok(!conflict.plan.skills.some(skill => skill.id === specialized.id));
});

test('비공개 파일명 조각은 제외하되 파일 확장자·일반 작업 주제와 남은 안전한 키워드는 검색할 수 있다', async () => {
  for (const [keywords, query] of [
    [['svg','animation'], 'svg animation'], [['aurora','svg','animation'], 'svg animation'],
    [['video','report'], 'video report'], [['/private/secret','animation'], 'animation'],
    [['norellan','animation'], 'animation'],
  ]) {
    const {calls} = await run({keywords, publicTopic: false, hits: []});
    assert.deepEqual(calls.queries, [query]);
  }
});

test('모델이 검색어를 비워도 프레임워크 전문 요청을 범용 코드 스킬만으로 처리하지 않는다', async () => {
  const generic = {...local, id: 'workspace-code'};
  const {calls, plan} = await run({active: [generic], localIds: [generic.id], keywords: [], specialty: ['remotion'], specialistId: generic.id});
  assert.deepEqual(calls.queries, ['remotion']);
  assert.equal(plan.skillDiscovery.status, 'installed');
});

test('해당 기술의 전문 스킬이 이미 선택된 경우 추가 설치를 하지 않는다', async () => {
  const {calls, plan} = await run({active: [local,specialized], localIds: [specialized.id], keywords: ['typst'], specialty: ['typst'], specialistId: specialized.id});
  assert.deepEqual(calls.queries, []);
  assert.equal(plan.skillDiscovery, undefined);
  assert.deepEqual(plan.skills.map(s => s.id), [specialized.id]);
});
