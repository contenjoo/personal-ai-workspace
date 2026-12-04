import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { getTask, listTasks, setPreferences } from '../store.mjs';

test('stdio clients read preferences and save validated drafts to the shared store', { timeout: 10000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'gyeot-mcp-test-'));
  const originalHome = process.env.GYEOT_HOME;
  process.env.GYEOT_HOME = home;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../mcp.mjs', import.meta.url))], {
    stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, GYEOT_HOME: home },
  });
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  t.after(async () => {
    child.stdin.end();
    await closed;
    if (originalHome === undefined) delete process.env.GYEOT_HOME;
    else process.env.GYEOT_HOME = originalHome;
    await rm(home, { recursive: true, force: true });
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let nextId = 0;
  async function rpc(method, params = {}) {
    const id = ++nextId;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const line = await lines.next();
    assert.equal(line.done, false);
    const message = JSON.parse(line.value);
    assert.equal(message.id, id);
    return message;
  }
  const response = await rpc('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  });
  assert.equal(response.result.protocolVersion, '2025-11-25');
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  assert.deepEqual((await rpc('tools/list')).result.tools.map(tool => tool.name), ['gyeot_preferences', 'gyeot_save_draft']);
  setPreferences('회의 전날 알려 주세요.');
  assert.equal((await rpc('tools/call', { name: 'gyeot_preferences' })).result.content[0].text, '회의 전날 알려 주세요.');
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
  const discovered = await rpc('server/discover', { _meta: meta });
  assert.ok(discovered.result.supportedVersions.includes('2026-07-28'));
  assert.ok(discovered.result._meta['io.modelcontextprotocol/serverInfo']);
  assert.equal((await rpc('tools/list', { _meta: meta })).result.resultType, 'complete');
  const draft = { request: '준비 회의 보관', title: '준비 회의', body: '안건을 검토합니다.' };
  const event = { title: '회의', date: '2026-12-03', start: '14:00', end: '14:30', location: '서울' };
  const saved = await rpc('tools/call', { name: 'gyeot_save_draft', arguments: { ...draft, event } });
  const [task] = listTasks();
  assert.equal(saved.result.isError, false);
  assert.ok(saved.result.content[0].text.includes(task.id));
  assert.equal(getTask(task.id).provider, 'native-mcp');
  assert.deepEqual(task.event, event);
  const invalid = await rpc('tools/call', { name: 'gyeot_save_draft', arguments: { ...draft, event: { ...event, date: '2026-02-31' } } });
  assert.equal(invalid.result.isError, true);
  const extra = await rpc('tools/call', { name: 'gyeot_save_draft', arguments: { ...draft, path: '/tmp/draft' } });
  assert.equal(extra.result.isError, true);
  assert.equal(listTasks().length, 1);
  assert.equal((await rpc('tools/call', { name: 'unknown' })).error.code, -32602);
  assert.equal((await rpc('tools/call', { name: 'gyeot_save_draft', arguments: draft, _meta: meta })).result.isError, false);
  assert.equal(listTasks().length, 2);
});
