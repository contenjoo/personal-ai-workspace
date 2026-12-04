import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from '../server.mjs';
import { createSkillCatalog } from '../skills-catalog.mjs';

test('스킬 설치가 다음 채팅과 기존 대화 기록에 반영된다', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-skills-http-'));
  const oldHome = process.env.GYEOT_HOME;
  process.env.GYEOT_HOME = root;
  const catalog = createSkillCatalog({root});
  const applied = [{id:'meeting-notes', name:'회의록'}];
  const seen = [];
  const installs = [];
  const server = createServer({
    providers:async () => [],
    skillCatalog:catalog,
    installSkill:async ({repository, skill}) => {
      installs.push({repository, skill});
      const directory = join(root, '.agents', 'skills', 'meeting-notes');
      await mkdir(directory, {recursive:true});
      await writeFile(join(directory, 'SKILL.md'), '---\nname: meeting-notes\ndescription: 회의 메모 정리\nmetadata:\n  display-name: 회의록\n---\n결정 사항을 정리한다.\n');
      return 'meeting-notes';
    },
    runWork:async ctx => {
      assert.equal(ctx.skillCatalog, catalog);
      const [skill] = await ctx.skillCatalog.load(['meeting-notes']);
      assert.match(skill.instructions, /결정 사항/);
      seen.push(ctx.previous);
      ctx.onStage({phase:'skills', skills:applied});
      return {title:'회의록', body:'결정 사항을 정리했습니다.', skills:applied};
    },
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    if (oldHome === undefined) delete process.env.GYEOT_HOME;
    else process.env.GYEOT_HOME = oldHome;
    await rm(root,{recursive:true,force:true});
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const get = async path => (await fetch(origin + path)).json();
  const post = (path, body, from = origin) => fetch(origin + path, {
    method:'POST', headers:{Origin:from,'Content-Type':'application/json'}, body:JSON.stringify(body),
  });
  const spec = {repository:'example/notes', skill:'meeting-notes'};
  assert.deepEqual(await get('/api/skills'), {skills:[]});
  assert.equal((await post('/api/skills/install',spec,'https://example.org')).status,403);
  assert.equal(installs.length,0);
  const installed = await post('/api/skills/install',spec);
  assert.equal(installed.status,200);
  const receipt = await installed.json();
  assert.equal(receipt.installed,'meeting-notes');
  assert.deepEqual(installs,[spec]);
  assert.deepEqual(receipt.skills,[{...applied[0],description:'회의 메모 정리',source:'project'}]);
  assert.deepEqual((await get('/api/skills')).skills, receipt.skills);
  const first = await post('/api/work',{provider:'claude', request:'회의 메모를 정리해 줘'});
  assert.equal(first.status,201);
  const task = await first.json();
  assert.deepEqual(task.skills,applied);
  assert.deepEqual((await get('/api/state')).tasks.find(row => row.id === task.id)?.skills,applied);
  const second = await post('/api/work',{provider:'claude',request:'짧게 고쳐줘',previousTaskId:task.id});
  assert.equal(second.status,201);
  assert.deepEqual(seen[1][0].skills,applied);
});
