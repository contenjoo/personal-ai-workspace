import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSkillCatalog } from '../skills-catalog.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'workspace-catalog-test-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  return {root, catalog:createSkillCatalog({root})};
}

test('기본 작업 스킬의 한국어 표시 이름과 실행 지침을 제공한다', async () => {
  const catalog = createSkillCatalog();
  const starters = (await catalog.list()).filter(skill => skill.source === 'bundled');
  const expected = ['workspace-code','workspace-document','workspace-meeting','workspace-spreadsheet','workspace-video'];
  assert.deepEqual(starters.map(skill => skill.id), expected);
  assert.ok(starters.every(skill => /[가-힣]/u.test(skill.label) && !('instructions' in skill)));
  const loaded = await catalog.load(expected);
  assert.ok(loaded.every(skill => skill.instructions.length > 150));
});

test('표준 YAML 메타데이터를 읽고 선택한 지침과 패키지 안의 텍스트만 불러온다', async t => {
  const {root,catalog} = await fixture(t);
  assert.deepEqual(await catalog.list(), []);
  const dir = join(root,'.agents','skills','editor');
  await mkdir(join(dir,'references'), {recursive:true});
  const outside = join(root,'unrelated.txt');
  await writeFile(outside, 'private outside text');
  await symlink(outside,join(dir,'references','escape.txt'));
  await writeFile(join(dir,'references','workflow.md'), 'review before delivery');
  await writeFile(join(dir,'script.js'), 'throw Error("should not run")');
  const manifest = ['---','name: editor','description: >-','  Edit documents','  and check citations.','metadata:','  display-name: 문서 편집','---','도구의 응답을 확인한다.',
    '[Workflow](references/workflow.md)', '[File](references/escape.txt)', '[Other](../../unrelated.txt)',
    '[Remote](https://example.org/x.md)', '[Code](script.js)'].join('\n');
  await writeFile(join(dir,'SKILL.md'),manifest);
  assert.deepEqual(await catalog.list(),[{id:'editor', name:'editor', label:'문서 편집', description:'Edit documents and check citations.',source:'project'}]);
  const [skill] = await catalog.load(['editor','editor']);
  assert.equal(skill.references.length,1);
  assert.deepEqual(skill.references[0],{path:'references/workflow.md',text:'review before delivery'});
  assert.match(skill.instructions,/도구의 응답/);
  await assert.rejects(catalog.load(['../../unrelated.txt']),/찾을 수 없습니다/);
});

test('외부 디렉터리 심볼릭 링크와 잘못된 매니페스트는 목록에 나타나지 않는다',async t => {
  const {root,catalog} = await fixture(t);
  const other = await mkdtemp(join(tmpdir(),'workspace-external-test-'));
  t.after(() => rm(other,{recursive:true,force:true}));
  const local = join(root,'.agents','skills');
  await mkdir(join(local,'bad'),{recursive:true});
  await writeFile(join(other,'SKILL.md'),'---\nname: personal\ndescription: content\n---\nprivate');
  await symlink(other,join(local,'elsewhere'));
  await writeFile(join(local,'bad','SKILL.md'),'---\nname: nope\ndescription: [broken\n---\noops');
  assert.deepEqual(await catalog.list(),[]);
});
