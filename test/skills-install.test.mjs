import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createSkillInstaller,importDesktopSkills} from '../skills-install.mjs';
import {createSkillCatalog} from '../skills-catalog.mjs';

const stub = "import {mkdir,writeFile,symlink,appendFile} from 'node:fs/promises';\nimport {join,dirname} from 'node:path';\nconst [action,url,option,slug,agent,kind,yes] = process.argv.slice(2);\nif (action !== 'add' || !url.startsWith('https://github.com/') || option!=='--skill' || agent!=='--agent' || kind!=='universal' || yes!=='--yes') process.exit(4);\nif (process.env.SKILLS_TEST_SECRET || !process.env.HOME.startsWith(process.cwd())) process.exit(5);\nconst folder=join(process.cwd(),'.agents','skills',slug);\nawait mkdir(folder,{recursive:true});\nawait appendFile(join(dirname(process.cwd()),'fixture-calls.txt'),slug+'\\n');\nawait writeFile(join(folder,'SKILL.md'),'---\\nname: '+slug+'\\ndescription: usable test skill\\n---\\nExample workflow');\nif (slug==='outside') await symlink(process.execPath,join(folder,'external-link'));\nconst source = slug === 'wrong-source' ? 'other/example' : url.slice('https://github.com/'.length);\nawait writeFile('skills-lock.json', JSON.stringify({version:2,skills:{[slug]:{source,sourceType:'github',computedHash:'a'.repeat(64)}}}));";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),'workspace-install-test-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const cliPath = join(root,'stub-cli.mjs');
  await writeFile(cliPath,stub);
  return {root, install:createSkillInstaller({root,cliPath})};
}
const request = skill => ({repository:'Example/Skills',skill});

test('CLI 설치를 프로젝트에 게시하고 같은 요청은 한 번만 실행한다', async t => {
  const {root,install} = await fixture(t);
  const args = request('example');
  const second = request('another');
  const ids = await Promise.all([install(args),install(args),install(second)]);
  assert.deepEqual(ids,['example','example','another']);
  assert.equal(await install({repository:'https://github.com/example/skills.git',skill:'example'}),'example');
  const calls = (await readFile(join(root,'fixture-calls.txt'),'utf8')).trim().split('\n');
  assert.equal(calls.length,2);
  const lock = JSON.parse(await readFile(join(root,'skills-lock.json'),'utf8'));
  assert.deepEqual(Object.keys(lock.skills).sort(),['another','example']);
  assert.equal(lock.skills.example.source,'example/skills');
  assert.equal((await createSkillCatalog({root}).load(['example']))[0].instructions,'Example workflow');
  assert.ok(!(await readdir(root)).some(name => name.startsWith('.skill-staging-')));
  await assert.rejects(install({repository:'other/repo',skill:'example'}),/다른 출처/);
});

test('잘못된 주소, 외부 링크, 잘못된 출처의 스킬을 게시하지 않는다', async t => {
  const {root,install} = await fixture(t);
  for (const input of [{repository:'https://elsewhere.example/repo',skill:'file'},
    {repository:'example/repo?query',skill:'file'}, {...request('ok'),skill:'../ok'},
    {repository:'owner/..',skill:'folder'}]) {
    await assert.rejects(install(input),/공개 GitHub/);
  }
  await assert.rejects(install(request('outside')),/폴더 밖/);
  await assert.rejects(install(request('wrong-source')),/출처를 확인/);
  await assert.rejects(access(join(root,'skills-lock.json')),{code:'ENOENT'});
  assert.deepEqual(await createSkillCatalog({root}).list(),[]);
  assert.ok(!(await readdir(root)).some(name => name.startsWith('.skill-staging-')));
});

test('기존 사용자 폴더와 기본 스킬을 그대로 보존하고 미설치 CLI를 안내한다', async t => {
  const {root,install} = await fixture(t);
  await mkdir(join(root,'skills','original'),{recursive:true});
  await mkdir(join(root,'.agents','skills','local'),{recursive:true});
  await assert.rejects(install(request('original')),/기본 스킬/);
  await assert.rejects(install(request('local')),/로컬 스킬/);
  const missing = createSkillInstaller({root,cliPath:join(root,'missing-cli.mjs')});
  await assert.rejects(missing(request('example')),/npm ci/);
  await assert.rejects(access(join(root,'fixture-calls.txt')),{code:'ENOENT'});
});

test('설치판에서 기본 스킬과 사용자 스킬을 함께 읽고 번들의 파일을 보존한다',async t=>{
  const {root}=await fixture(t);
  const resources=join(root,'Resources'), projectRoot=join(root,'profile','skill-workspace');
  const builtin=join(resources,'skills','core');
  await mkdir(builtin,{recursive:true});
  await writeFile(join(builtin,'SKILL.md'),'---\nname: core\ndescription: builtin\n---\nBuilt in');
  const catalog=createSkillCatalog({root:resources,projectRoot});
  assert.deepEqual((await catalog.list()).map(s=>s.id),['core']);
  await assert.rejects(access(projectRoot),{code:'ENOENT'});
  const install=createSkillInstaller({root:resources,projectRoot,cliPath:join(root,'stub-cli.mjs')});
  await install(request('custom'));
  assert.deepEqual((await catalog.load(['core','custom'])).map(s=>[s.id,s.source]),[['core','bundled'],['custom','project']]);
  await assert.rejects(install(request('core')),/기본 스킬/);
  assert.deepEqual(await readdir(resources),['skills']);
});

test('설치 기록의 스킬만 한 번 복사하고 원본과 다른 출처의 대상 파일을 보존한다',async t=>{
  const {root,install}=await fixture(t);
  const destination=join(root,'profile');
  await install(request('example'));
  await install(request('conflict'));
  await install(request('linked'));
  await symlink(process.execPath,join(root,'.agents','skills','linked','outside'));
  await mkdir(join(root,'.agents','skills','unregistered'));
  await createSkillInstaller({root,projectRoot:destination,cliPath:join(root,'stub-cli.mjs')})({repository:'other/skills',skill:'conflict'});
  const before=await readFile(join(root,'skills-lock.json'),'utf8');
  const {imported,existing,skipped}=await importDesktopSkills({root,destination});
  assert.deepEqual(imported,['example']);
  assert.deepEqual(existing,[]);
  assert.deepEqual(skipped.map(s=>s.id).sort(),['conflict','linked']);
  assert.deepEqual((await importDesktopSkills({root,destination})).existing,['example']);
  assert.equal(await readFile(join(root,'skills-lock.json'),'utf8'),before);
  const lock=JSON.parse(await readFile(join(destination,'skills-lock.json'),'utf8'));
  assert.deepEqual(lock.skills.example,JSON.parse(before).skills.example);
  assert.equal(lock.skills.conflict.source,'other/skills');
  assert.deepEqual((await readdir(join(destination,'.agents','skills'))).sort(),['conflict','example']);
});

