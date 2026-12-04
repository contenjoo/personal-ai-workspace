import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkPlan, verifiedResearch } from '../work-plan.mjs';

const base = { request: '요청', today: '2026-12-02' };
const result = (extra = {}) => ({ title: '작업', body: '내용', files: [], videos: [], ...extra });
const core = ({ title, body, event }) => ({ title, body, event });

test('a single task runs once and preserves a source filename with no suffix', async () => {
  let count = 0;
  const r = await createWorkPlan(base, async () => {
    count++;
    return result({ files: [{ name: 'Makefile', content: 'build:\n\t@echo done\n' }] });
  }, core);
  assert.equal(count, 1);
  assert.equal(r.files[0].name, 'Makefile');
});

test('multiple specialists run independently; one failure preserves the other actual result', async () => {
  const calls = [], stages = [];
  const context = { ...base, onStage: stage => stages.push(stage) };
  const r = await createWorkPlan(context, async (_rules, data) => {
    if (!data.assignment) return result({ body: '모두 완료', jobs: [{ role: 'writing', brief: '안내문' }, { role: 'code', brief: '코드' }] });
    calls.push(data.assignment);
    if (data.assignment === '코드') throw new Error('network');
    return result({ files: [{ name: '행사.docx', content: '# 일정' }] });
  }, core);
  assert.deepEqual(calls.sort(), ['안내문', '코드']);
  assert.deepEqual(stages, [{ phase: 'delegated', roles: ['writing', 'code'] }]);
  assert.deepEqual(r.files, [{ name: '행사.docx', content: '# 일정' }]);
  assert.equal(r.issues.length, 1);
  assert.doesNotMatch(r.body, /모두 완료/);
});

test('unknown video input cannot produce an edit result', async () => {
  const video = { name: 'out.mp4', inputId: 'other', start: 0, end: 2, mute: false, aspect: 'original', speed: 1 };
  await assert.rejects(createWorkPlan({ ...base, inputs: [{ id: 'clip', kind: 'video', name: 'clip.mp4' }] },
    async () => result({ videos: [video] }), core), /파일 조건/);
});

test('public sources must appear in completed native search results', () => {
  const found = { url: 'https://www.w3.org/TR/WCAG22/', title: 'WCAG 2.2', type: 'text_result' };
  const trace = [
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'https://wrong.example/' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'web_search', results: [found] } }),
  ].join('\n');
  const checked = verifiedResearch({ summary: '확인', urls: [found.url, 'https://wrong.example/'] }, trace);
  assert.deepEqual(checked.sources, [{ url: found.url, title: found.title }]);
  assert.throws(() => verifiedResearch({ summary: '확인', urls: ['https://wrong.example/'] }, trace));
});

test('the research worker only receives a public topic and returns its references to the author', async () => {
  const sources = [{ url: 'https://www.w3.org/TR/WCAG22/', title: '권고안' }];
  const context = { ...base, request: 'WCAG 2.2를 공개 웹에서 확인해줘', inputs: [{ name: 'note.txt', id: '1', kind: 'text', text: 'private' }] };
  let topic;
  const r = await createWorkPlan(context, async (_rules, input) => input.webEvidence
    ? result({ body: input.webEvidence.summary })
    : result({ researchTopic: 'WCAG 2.2 그리고 private' }), core, async value => {
      topic = value;
      return { summary: '공개 자료 확인', sources };
    });
  assert.equal(topic, context.request);
  assert.ok(!topic.includes('private'));
  assert.deepEqual(r.sources, sources);
  assert.ok(r.body.includes(sources[0].url));
});
