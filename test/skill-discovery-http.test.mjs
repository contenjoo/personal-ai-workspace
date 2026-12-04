import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from '../server.mjs';

test('자동 설치 중인 채팅의 진행 상태와 재시도·설치 기록을 같은 작업으로 보존한다', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'skill-discovery-http-'));
  const originalHome = process.env.GYEOT_HOME;
  process.env.GYEOT_HOME = directory;
  const searchStarted = Promise.withResolvers();
  const finishSearch = Promise.withResolvers();
  const installStarted = Promise.withResolvers();
  const finishInstall = Promise.withResolvers();
  const candidate = {repository:'example/design', skill:'diagram-notes'};
  let runs = 0;
  const server = createServer({
    providers:async () => [],
    searchPublicSkills:async query => {
      assert.equal(query,'diagram');
      searchStarted.resolve();
      await finishSearch.promise;
      return [candidate];
    },
    installSkill:async choice => {
      assert.deepEqual(choice,candidate);
      installStarted.resolve();
      await finishInstall.promise;
      return choice.skill;
    },
    runWork:async ({request, searchPublicSkills, installSkill, onStage}) => {
      runs++;
      assert.equal(request,'순서도를 만들어 줘');
      onStage({phase:'skill-search'});
      const [choice] = await searchPublicSkills('diagram');
      onStage({phase:'skill-install',...choice});
      const id = await installSkill(choice);
      return {title:'순서도', body:'작성했습니다.', files:[{name:'흐름.md',content:'접수 → 완료'}],
        skillDiscovery:{status:'installed',...choice}, skills:[{id,name:id}]};
    },
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(async () => {
    finishSearch.resolve(); finishInstall.resolve();
    await new Promise(resolve => server.close(resolve));
    if (originalHome === undefined) delete process.env.GYEOT_HOME;
    else process.env.GYEOT_HOME = originalHome;
    await rm(directory, {recursive:true,force:true});
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const requestId = randomUUID();
  const get = async path => (await fetch(origin + path)).json();
  const post = () => fetch(origin + '/api/work', {
    method:'POST', headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({request:'순서도를 만들어 줘',provider:'codex',clientRequestId:requestId}),
  });
  const pending = post();
  await searchStarted.promise;
  assert.match((await get('/api/work-status/' + requestId)).message,/Vercel Skills/);
  finishSearch.resolve();
  await installStarted.promise;
  assert.match((await get('/api/work-status/' + requestId)).message,/diagram-notes.*설치/);
  finishInstall.resolve();
  const response = await pending;
  assert.equal(response.status,201);
  const task = await response.json();
  assert.deepEqual(task.skillDiscovery,{status:'installed',...candidate});
  assert.equal(task.skills[0].id,candidate.skill);
  assert.equal(task.artifacts.length,1);
  assert.equal(await (await fetch(origin + '/api/artifacts/' + task.artifacts[0].id)).text(),'접수 → 완료');
  const retry = await post();
  assert.equal(retry.status,200);
  assert.equal((await retry.json()).id,task.id);
  assert.deepEqual((await get('/api/state')).tasks[0].skillDiscovery,task.skillDiscovery);
  assert.equal(runs,1);
});
