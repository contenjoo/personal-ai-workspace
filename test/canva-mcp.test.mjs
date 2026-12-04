import assert from 'node:assert/strict';
import test from 'node:test';
import {canvaMcpUrl,createCanvaMcpClient,canvaDesignUrl} from '../canva-mcp.mjs';
import {createWorkPlan} from '../work-plan.mjs';

const original='https://www.canva.com/design/DAFexample1/edit';
const reference={id:'DAFexample1',title:'채용 소개',url:original};
const string={type:'string'};
function definition(name,properties) {
  return {name,inputSchema:{type:'object',properties,required:[]}};
}
const catalog=[definition('search-designs',{query:string,limit:{type:'integer'},ownership:string,sort_by:string,user_intent:string}),
  definition('get-design',{design_id:string}),definition('resolve-shortlink',{shortlink_id:string}),definition('copy-design',{})];
function fixture({sse=false,tools=catalog,searchData={results:[reference],continuation:'next'},
    accessToken=async()=>'test-only',failureStatus=()=>undefined,listPage=()=>({tools})}={}) {
  const calls=[],requests=[];
  const api=createCanvaMcpClient({accessToken,async fetchImpl(url,opts) {
    assert.equal(String(url),canvaMcpUrl);
    assert.equal(opts.redirect,'error');
    const headers=new Headers(opts.headers);
    const token=headers.get('authorization');
    assert.match(token,/^Bearer (?:test-only|renewed)$/u);
    if (opts.method==='DELETE') return new Response(null,{status:204});
    if (opts.method==='GET') return new Response(null,{status:405});
    const {id,method,params}=JSON.parse(opts.body);
    requests.push({method,params,token});
    const httpStatus=failureStatus(method,token);
    if (httpStatus) return new Response(null,{status:httpStatus});
    let result;
    if (method==='initialize') result={protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'test-canva',version:'1.0'}};
    else if (method==='notifications/initialized') return new Response(null,{status:202});
    else if (method==='tools/list') result=listPage(params?.cursor);
    else if (method==='tools/call') {
      calls.push(params);
      switch (params.name) {
        case 'search-designs': result={content:[{type:'text',text:JSON.stringify(searchData)}]};break;
        case 'resolve-shortlink': result={content:[],structuredContent:{target_url:original}};break;
        case 'read-design': result={content:[{type:'text',text:JSON.stringify({design_metadata:{...reference,page_count:7}})}]};break;
        case 'get-design': result={content:[],structuredContent:{design:{...reference,urls:{edit_url:original},page_count:5}}};break;
        default: assert.fail('unrequested tool');
      }
    } else assert.fail(method);
    const data=JSON.stringify({jsonrpc:'2.0',id,result});
    return new Response(sse?'event: message\ndata: '+data+'\n\n':data,{headers:{
      'content-type':sse?'text/event-stream':'application/json','mcp-session-id':'ephemeral-test'}});
  }});
  return {api,calls,requests};
}
for (const sse of [true,false]) {
  test('Canva '+(sse?'SSE':'JSON')+' 인증 세션으로 실제 광고된 도구를 발견하고 디자인 출처를 읽는다',async()=>{
    const {api,calls}=fixture({sse});
    assert.deepEqual(await api.listTools(),catalog.map(t=>t.name));
    assert.deepEqual(await api.search('채용',{limit:1}),{items:[reference],more:true});
    assert.deepEqual(await api.getDesign('https://canva.link/example'),{...reference,pageCount:5});
    assert.deepEqual(calls.map(t=>t.name),['search-designs','resolve-shortlink','get-design']);
    assert.equal(calls[0].arguments.query,'채용');
    assert.equal(calls[0].arguments.sort_by,'relevance');
    assert.equal(calls[2].arguments.design_id,original);
  });
}

test('공식 401에 거절된 토큰을 한 번 갱신하고 읽기 작업을 원래 세션 범위로 재시도한다',async()=>{
  const tokens=[];
  const {api,requests}=fixture({accessToken:async input=>{tokens.push(input);return input?'renewed':'test-only';},
    failureStatus:(method,token)=>method==='tools/call' && token==='Bearer test-only'?401:undefined});
  assert.deepEqual((await api.search('채용')).items,[reference]);
  assert.deepEqual(tokens,[undefined,{rejectedToken:'test-only'}]);
  assert.deepEqual(requests.filter(r=>r.method==='tools/call').map(r=>r.token),['Bearer test-only','Bearer renewed']);
});

test('반복된 401은 두 번째 요청에서 종료하며 403은 토큰을 갱신하지 않는다',async()=>{
  for (const status of [401,403]) {
    const tokens=[];
    const {api}=fixture({accessToken:async input=>{tokens.push(input);return input?'renewed':'test-only';},
      failureStatus:method=>method==='initialize'?status:undefined});
    await assert.rejects(api.listTools(),/접근 권한/);
    assert.equal(tokens.length,status===401?2:1);
  }
});

test('도구 목록의 다음 페이지까지 검색하고 순환하는 커서가 나타나면 중단한다',async()=>{
  const {api,requests}=fixture({listPage:cursor=>cursor?{tools:[catalog[0]]}:{tools:[catalog[1]],nextCursor:'second'}});
  assert.deepEqual(await api.listTools(),['get-design','search-designs']);
  assert.deepEqual((await api.search('채용')).items,[reference]);
  assert.deepEqual(requests.filter(r=>r.method==='tools/list').map(r=>r.params.cursor),[undefined,'second',undefined,'second']);
  const cycle=fixture({listPage:cursor=>({tools:[catalog[0]],nextCursor:cursor==='a'?'b':'a'})});
  await assert.rejects(cycle.api.listTools(),/다음 페이지/);
  assert.equal(cycle.requests.filter(r=>r.method==='tools/list').length,3);
});

test('현재 Canva의 items 검색 결과와 read-design 메타데이터 도구를 지원한다',async()=>{
  const tools=[catalog[0],definition('read-design',{design_id:string,filter:{type:'object'}})];
  const {api,calls}=fixture({tools,searchData:{items:[{id:reference.id,title:reference.title,urls:{edit_url:original}}]}});
  const answer=await createWorkPlan({canva:api,request:'Canva에서 최근 디자인을 찾아줘'},async()=>({
    action:'search',query:'',limit:5,ownership:'any',compose:false,reference:-1}),x=>x);
  assert.equal(answer.sources[0].url,original);
  assert.equal(calls[0].arguments.sort_by,'modified_descending');
  assert.ok(!Object.hasOwn(calls[0].arguments,'query'));
  assert.equal((await api.getDesign(reference.id)).pageCount,7);
  assert.deepEqual(calls[1].arguments.filter,{fields:['design_metadata']});
});

test('미인증 계정·목록에 없는 도구·출처 검증 오류는 원격 작업 결과로 보고하지 않는다',async()=>{
  await assert.rejects(createCanvaMcpClient({accessToken:async()=>null}).listTools(),/계정/);
  const missing=fixture({tools:[catalog[1]]});
  await assert.rejects(missing.api.search('자료'),/제공하지 않습니다/);
  assert.equal(missing.calls.length,0);
  const bad=fixture({searchData:{results:[{...reference,url:'https://example.org/fake'}]}});
  await assert.rejects(bad.api.search('자료'),/응답을 읽을 수 없습니다/);
  for (const url of ['http://www.canva.com/design/no','https://evil.example/design/DA1','https://a@canva.com/design/DA1','https://www.canva.com.evil.example/design/DAX']) assert.equal(canvaDesignUrl(url),'');
});
test('한 줄의 Canva 요청으로 공식 조회만 실행하고 현재 대화의 원본 링크를 전달한다',async()=>{
  const {api,calls}=fixture();
  const log=[];
  const options={canva:api,today:'2026-12-02',onStage:s=>log.push(s)};
  const response=await createWorkPlan({...options,request:'Canva에서 채용 디자인 한 개 찾아 줘'},async()=>({
    action:'search',query:'채용',limit:1,ownership:'any',compose:false,reference:-1}),x=>x);
  assert.deepEqual(response.sources,[{title:reference.title,url:original}]);
  assert.ok(response.body.includes(original));assert.equal(log[0].phase,'canva');
  const prior={request:'내 Canva 자료',sources:response.sources};
  const detail=await createWorkPlan({...options,request:'첫 번째 디자인은 몇 페이지야?',previous:[prior]},async(_rules,{references})=>{
    assert.equal(references[0].ref,original);
    return {action:'get',query:'',limit:1,ownership:'any',compose:false,reference:0};
  },x=>x);
  assert.match(detail.body,/5페이지/);
  const unsupported=await createWorkPlan({...options,request:'Canva 디자인을 게시해 줘'},async()=>({action:'unsupported'}),x=>x);
  assert.match(unsupported.body,/원본 링크 확인/);
  assert.deepEqual(calls.map(r=>r.name),['search-designs','get-design']);
});
