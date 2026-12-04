import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeSkillQuery,searchPublicSkills} from '../skills-discovery.mjs';

const row = (slug, source='vercel-labs/skills') => ({id:source+'/'+slug, skillId:slug, name:slug, source, installs:13});
const fixture = skills => ({fetchImpl:async () => Response.json({skills})});

test('공개 기술 키워드만 정규화하고 계정, URL, 긴 요청은 전송하지 않는다',async () => {
  assert.equal(normalizeSkillQuery('  3D   Node.js  '),'3d nodejs');
  assert.equal(normalizeSkillQuery('C++ video'),'c++ video');
  for (const input of ['','alice@example.org','/tmp/editor.txt','short word becomes a sentence','account-202611','john\nproject','https://example.org/a','employees.csv','12345','a'.repeat(65)]) {
    assert.equal(normalizeSkillQuery(input),'');
    assert.deepEqual(await searchPublicSkills(input,{fetchImpl:async () => { throw Error('unexpected network call'); }}),[]);
  }
});

test('CLI의 공식 검색 주소에 요청하고 일치한 GitHub 좌표만 중복 없이 반환한다',async () => {
  const rows = [row('guide'), row('guide'), {...row('other'),source:'other/repo'}, {...row('wrong'),skillId:'different'}, row('constructor'), row('test','owner/..'),
    {...row('manual'),description:' read \n docs ',sourceType:'github'}, {...row('next'),sourceType:'well-known'}];
  const result = await searchPublicSkills('video editing',{fetchImpl:async (url,opts) => {
    assert.equal(url.origin,'https://skills.sh'); assert.equal(url.pathname,'/api/search'); assert.equal(url.searchParams.get('q'),'video editing');
    assert.equal(url.searchParams.get('limit'),'8'); assert.equal(opts.redirect,'error'); assert.ok(opts.signal instanceof AbortSignal);
    return Response.json({skills:rows});
  }});
  assert.deepEqual(result,[{repository:'vercel-labs/skills',skill:'guide',name:'guide',installs:13},{repository:'vercel-labs/skills',skill:'manual',name:'manual',description:'read docs',installs:13}]);
});

test('결과 개수와 읽는 바이트를 제한하고 빈 목록과 일시 오류를 구분한다',async () => {
  assert.equal((await searchPublicSkills('pdf',fixture(Array.from({length:16},(_,i)=>row('slug-'+i))))).length,8);
  assert.deepEqual(await searchPublicSkills('pdf',fixture([])),[]);
  await assert.rejects(searchPublicSkills('pdf',{fetchImpl:async()=>new Response(null,{status:429})}),/요청이 많습니다/);
  await assert.rejects(searchPublicSkills('pdf',{fetchImpl:async()=>Response.json({different:[]})}),/응답 형식/);
  const large = new Response(' '.repeat(96*1024+1));
  await assert.rejects(searchPublicSkills('pdf',{fetchImpl:async()=>large}),/너무 큽니다/);
});

test('복합 질의가 같은 이름의 복제본으로 채워지면 기술어로 한 번 더 찾는다', async () => {
  const primary = [row('remotion-video-creation','affaan-m/ecc'),row('remotion-render','inference-sh/skills'),
    ...Array.from({length:6},(_,i)=>({...row('remotion-render','mirror-'+i+'/skills'),installs:1_000_000}))];
  const shorter = [row('remotion-best-practices','remotion-dev/skills'),row('remotion-render','remotion-dev/skills'),
    row('remotion-create','remotion-dev/skills'),row('remotion-to-hyperframes','heygen-com/hyperframes')];
  const calls = [];
  const results = await searchPublicSkills('react remotion animation',{fetchImpl:async url => {
    const term = url.searchParams.get('q');
    calls.push(term);
    return Response.json({skills:term === 'remotion' ? shorter : primary});
  }});
  assert.deepEqual(calls,['react remotion animation','remotion']);
  assert.deepEqual(results.slice(0,3).map(r=>[r.repository,r.skill]),[
    ['affaan-m/ecc','remotion-video-creation'],['remotion-dev/skills','remotion-best-practices'],['remotion-dev/skills','remotion-render']]);
  assert.equal(results.filter(r=>r.skill==='remotion-render').length,1);
});

test('검색을 보완할 때 빈 원질의, 단어 하나, 보완 요청 실패를 구분한다',async () => {
  const calls=[];
  const collect = async url => {
    const term=url.searchParams.get('q'); calls.push(term);
    return Response.json({skills:term==='figma' ? [row('figma-design')] : []});
  };
  assert.equal((await searchPublicSkills('create figma design',{fetchImpl:collect}))[0].skill,'figma-design');
  assert.deepEqual(calls,['create figma design','figma']);
  calls.length=0;
  assert.deepEqual(await searchPublicSkills('design',{fetchImpl:collect}),[]);
  assert.deepEqual(calls,['design']);
  const duplicates=[row('toolkit','one/repo'),row('toolkit','two/repo')];
  const failure=async url => url.searchParams.get('q')==='toolkit guide' ? Response.json({skills:duplicates}) : new Response(null,{status:503});
  assert.deepEqual((await searchPublicSkills('toolkit guide',{fetchImpl:failure})).map(r=>r.repository),['one/repo']);
});
