import test from 'node:test';
import assert from 'node:assert/strict';
import {createJooShowClient, getJooShowImages, jooShowMcpConfig, prepareJooShowWork} from '../jooshow-mcp.mjs';

const slug='canva-guide';
const cover = (n, s = slug) => 'https://brilliant-shark-334.convex.site/img/'+s+'/'+(n-1)+'?revision=2';
const summary={slug,title:'캔바 예시',categoryLabel:'Canva 가이드',stepCount:22};
function fixture(respond) {
  const calls=[];
  const client=createJooShowClient({fetchImpl:async (url, options) => {
    assert.equal(url,jooShowMcpConfig.url);
    assert.equal(options.redirect,'error');
    const {id,method,params}=JSON.parse(options.body);
    calls.push({method,params});
    const result=respond(method,params);
    return Response.json({jsonrpc:'2.0',id,result});
  }});
  return {client,calls};
}

test('공개 가이드 20단계씩 이어 읽고 확인된 이미지에만 렌더 키를 붙인다',async()=>{
  const {client,calls}=fixture((method,{name,arguments:args})=>{
    if (method==='tools/list') return {tools:['search_guides','get_guide','get_jooshow_info'].map(name=>({name}))};
    assert.equal(name,'get_guide');
    const start=args.startStep;
    const rows=Array.from({length:start===1?20:2},(_,i)=>({number:start+i,description:'단계 '+(start+i),imageUrl:i===1 ? 'https://example.org/img/canva-guide/1' : cover(start+i)}));
    return {structuredContent:{...summary,steps:rows,nextStartStep:start===1?21:null}};
  });
  assert.equal((await client.status()).connected,true);
  const result=await prepareJooShowWork({jooShow:client,request:'https://joo.show/canva-guide 이걸 영상으로 만들어줘'},()=>assert.fail());
  assert.equal(result.evidence.guide.steps.length,22);
  assert.equal(result.evidence.guide.steps[0].asset,'joo-step-1');
  assert.equal(result.evidence.guide.steps[1].asset,undefined);
  assert.deepEqual(result.sources,[{title:'캔바 예시',url:'https://joo.show/canva-guide'}]);
  assert.deepEqual(calls.slice(1).map(c=>c.params.arguments.startStep),[1,21]);
});
test('공개 주제 검색·가이드 선택·빈 결과와 무관한 요청',async()=>{
  const all=[{...summary,slug:'first',stepCount:2},{...summary,slug:'second',stepCount:2}];
  const calls=[];
  const jooShow={search:async args=>(calls.push(args),all),getGuide:async slug=>({...all[1],slug,url:'https://joo.show/'+slug,steps:[]})};
  const ask=async (_,input)=>input.candidates ? {index:1} : {action:'read',query:'캔바',category:'',limit:4};
  assert.equal((await prepareJooShowWork({jooShow,request:'joo.show 캔바 과정을 정리해줘'},ask)).evidence.guide.slug,'second');
  assert.equal(calls[0].query,'캔바');
  assert.equal(await prepareJooShowWork({jooShow,request:'기념일 축하 영상 만들어줘'},()=>assert.fail()),undefined);
  await assert.rejects(prepareJooShowWork({jooShow:{search:async()=>[]},request:'joo.show에서 가이드를 읽고 영상 만들기'},ask),/찾지 못/);
  await assert.rejects(prepareJooShowWork({jooShow,request:'joo.show 검색'},async()=>({action:'search',query:'member@example.org'})),/공개 주제/);
});
test('가이드가 비공개이거나 페이지가 바뀐 경우 완료를 보고하지 않는다',async()=>{
  const hidden=fixture(()=>({isError:true,content:[]}));
  await assert.rejects(hidden.client.getGuide(slug),/공개 가이드/);
  const stuck=fixture(()=>({structuredContent:{...summary,steps:[],nextStartStep:1}}));
  await assert.rejects(stuck.client.getGuide(slug),/정보를 확인하지/);
});
test('선택한 가이드 화면을 한 번만 가져오고 명시한 출처·단계와 파일 형식을 확인한다',async()=>{
  const bytes=Buffer.from([137,80,78,71,13,10,26,10,1,2,3,4]);
  const evidence={guide:{slug,steps:[{asset:'joo-step-1',number:1,imageUrl:cover(1)}]}};
  let fetched=0;
  const out=await getJooShowImages(evidence,['joo-step-1','joo-step-1'],{fetchImpl:async(url,opts)=>{
    fetched++;assert.equal(url,cover(1));assert.equal(opts.redirect,'error');
    return new Response(bytes,{headers:{'content-type':'image/png'}});
  }});
  assert.equal(fetched,1);assert.deepEqual(out['joo-step-1'],bytes);
  await assert.rejects(getJooShowImages(evidence,['joo-step-3'],{fetchImpl:()=>assert.fail()}),/단계/);
  const replaced={guide:{slug,steps:[{asset:'joo-step-1',number:1,imageUrl:cover(1,'other-guide')}]}};
  await assert.rejects(getJooShowImages(replaced,['joo-step-1'],{fetchImpl:()=>assert.fail()}),/단계/);
  await assert.rejects(getJooShowImages(evidence,['joo-step-1'],{fetchImpl:async()=>new Response('text',{headers:{'content-type':'image/png'}})}),/형식/);
});
test('여러 공개 가이드를 함께 요청하면 각 가이드의 같은 단계 번호를 구분한다',async()=>{
  const calls=[];
  const client={async getGuide(slug) {calls.push(slug);return {...summary,slug,url:'https://joo.show/'+slug,steps:[{number:1,asset:'joo-step-1',imageUrl:cover(1,slug)}]};}};
  const response=await prepareJooShowWork({jooShow:client,request:'https://joo.show/first 와 https://joo.show/second 두 가이드를 영상으로 만들어줘'},()=>assert.fail());
  assert.deepEqual(calls,['first','second']);
  assert.deepEqual(response.sources.map(s=>s.url),['https://joo.show/first','https://joo.show/second']);
  assert.equal(response.evidence.additionalGuides[0].steps[0].asset,'joo-2-step-1');
  const selected=await getJooShowImages(response.evidence,['joo-2-step-1'],{fetchImpl:async url=>{
    assert.equal(url,cover(1,'second'));return new Response(Uint8Array.from([255,216,255,0]),{headers:{'content-type':'image/jpeg'}});
  }});
  assert.deepEqual(Object.keys(selected),['joo-2-step-1']);
});
