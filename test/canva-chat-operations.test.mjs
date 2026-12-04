import assert from 'node:assert/strict';
import test from 'node:test';
import {createWorkPlan} from '../work-plan.mjs';
import {canvaDraftDecision} from '../canva-chat.mjs';
import MarkdownIt from 'markdown-it';

const one={id:'DAExampleOne',title:'바다 주간',pageCount:4,url:'https://www.canva.com/design/DAExampleOne/edit'};
const two={id:'DAExampleTwo',title:'숲 주간',pageCount:3,url:'https://www.canva.com/design/DAExampleTwo/edit'};
const source=({url,title})=>({url,title});
const files=(extra={})=>({action:'export',from:'',to:'',page:0,pages:[],format:'pdf',query:'',reference:-1,...extra});
const edit=(extra={})=>files({action:'edit',from:'바다',to:'여름',page:1,...extra});

function fixture(catalog=[one,two]) {
  const calls=[];
  const canva={
    search:async q=>{calls.push(['search',q]);return {items:catalog.filter(i=>i.title.includes(q)),more:false};},
    getDesign:async target=>{
      calls.push(['get',target]);const selected=catalog.find(i=>i.id===target || i.url===target);
      assert.ok(selected);return selected;
    },
    prepareTextEdit:async(id,change)=>{
      calls.push(['edit',id,change]);return {transactionId:'fake-private-transaction',designId:id,page:change.page || 1,...change};
    },
    exportDesign:async(id,options)=>{
      calls.push(['export',id,options]);return {format:options.format,urls:['https://download.canva.com/fake-file']};
    },
  };
  async function chat(request,intent,prior=[]) {
    let asked=0;
    const result=await createWorkPlan({request,canva,previous:prior,members:[{provider:'codex'},{provider:'claude'}]},
      async()=>{asked++;assert.equal(asked,1,'team workers must not repeat the remote operation');return intent;},
      x=>x);
    assert.equal(asked,1);
    return result;
  }
  return {calls,canva,chat};
}

test('채팅의 지정된 한 디자인과 페이지에 초안 1개를 준비하고 PDF 요청을 승인 시점까지 보관한다',async()=>{
  const {chat,calls}=fixture();
  const reply=await chat(one.url+' 첫 페이지의 “바다”를 “여름”으로 바꿔서 PDF로 줘.',edit());
  assert.deepEqual(calls,[['get',one.url],['edit',one.id,{from:'바다',to:'여름',page:1}]]);
  assert.deepEqual(reply.canvaDraft,{transactionId:'fake-private-transaction',designId:one.id,page:1,url:one.url,title:one.title,from:'바다',to:'여름',format:'pdf'});
  assert.equal(reply.canvaExport,undefined);assert.ok(!reply.body.includes('fake-private-transaction'));
  assert.deepEqual(reply.sources,[source(one)]);
});

test('2페이지의 제목·기존 문구·새 문구 안 Markdown이 대화에서 원문 그대로 표시된다',async()=>{
  const title='모집 **안내** [여름](https://example.org/guide)';
  const from='**기존** [참고](https://example.org/info)\n```';
  const to='**중요** ![표지](https://example.org/cover.png)';
  const {chat}=fixture([{...one,title}]);
  const result=await chat(one.url+' 2페이지의 “'+from+'”를 “'+to+'”로 바꿔 줘.',edit({from,to,page:2,format:''}));
  const md=new MarkdownIt({html:false,linkify:true,maxNesting:36});
  const blocks=md.parse(result.body,{}).filter(token=>token.type==='fence');
  assert.deepEqual(blocks.map(token=>token.content),[from+'\n',to+'\n']);
  const html=md.render(result.body);
  assert.ok(html.includes(title));assert.ok(html.includes('2페이지'));
  assert.ok(!/<(?:a|img)\s/iu.test(html));assert.ok(!html.includes('<strong>중요</strong>'));
  assert.deepEqual([result.canvaDraft.page,result.canvaDraft.from,result.canvaDraft.to],[2,from,to]);
});

test('같은 대화의 하나뿐인 디자인과 순서로 지정한 디자인에서 파일을 가져온다', async()=>{
  const {chat,calls}=fixture();
  const single=await chat('이 디자인을 PDF로 줘.',files(),[{sources:[source(two)]}]);
  assert.equal(single.canvaExport.title,two.title);
  const options=files({format:'png',pages:[2]});
  const second=await chat('두 번째 디자인의 2페이지만 PNG로 줘.',options,[{sources:[source(one),source(two)]}]);
  assert.deepEqual(second.canvaExport,{title:two.title,format:'png',urls:['https://download.canva.com/fake-file']});
  assert.deepEqual(calls.at(-1),['export',two.id,{format:'png',pages:[2]}]);
  assert.ok(!second.body.includes('download.canva.com'));assert.deepEqual(second.sources,[source(two)]);
});

test('이름을 명시한 디자인은 정확히 하나와 일치해야 한다',async()=>{
  const {chat,calls}=fixture();
  await chat('Canva 바다 주간 디자인을 PDF로 줘.',files({query:one.title}));
  assert.deepEqual(calls[0],['search',one.title]);
  const duplicate={...two,title:one.title};
  const other=fixture([one,duplicate]);
  await assert.rejects(other.chat('Canva 바다 주간을 PDF로 줘.',files({query:one.title})),/디자인 하나/);
  assert.deepEqual(other.calls,[['search',one.title]]);
});

test('디자인이 모호하거나 여러 개이면 추정한 reference로 원문을 변경하지 않는다',async()=>{
  const {chat,calls}=fixture();
  const previous=[{sources:[source(one),source(two)]}];
  await assert.rejects(chat('첫 페이지의 바다를 여름으로 바꿔서 PDF로 줘.',edit({reference:0}),previous),/디자인 하나/);
  await assert.rejects(chat(one.url+' '+two.url+' 바다를 여름으로 수정하고 PDF로 줘.',edit({reference:0,page:0})),/디자인 하나/);
  await assert.rejects(chat(one.url+' 기존 문구를 여름으로 바꿔.',edit({from:'임의 원문',format:'',page:0})),/원문과 새 문구/);
  assert.equal(calls.length,0);
});

test('형식과 페이지가 요청에 맞지 않으면 export 호출 전 확인한다',async()=>{
  const {chat,calls}=fixture();
  await assert.rejects(chat(one.url+' PNG로 내보내 줘.',files()),/형식을 하나/);
  await assert.rejects(chat(one.url+' 파일로 내보내 줘.',files({format:''})),/파일 형식/);
  await assert.rejects(chat(one.url+' 9페이지를 PNG로 줘.',files({format:'png',pages:[9]})),/페이지 수보다/);
  assert.ok(calls.every(([action])=>action==='get'));
  const selected=await chat(one.url+' 2, 3페이지만 PDF로 줘.',files());
  assert.equal(selected.canvaExport.format,'pdf');
  assert.deepEqual(calls.at(-1),['export',one.id,{format:'pdf',pages:[2,3]}]);
  await assert.rejects(chat(one.url+' 999999999999999999999페이지를 PDF로 줘.',files()),/페이지 번호/);
  await assert.rejects(chat(one.url+' 1페이지의 바다를 여름으로 바꿔서 PDF로 줘.',edit({page:0})),/변경할 페이지/);
});

test('편집 응답의 페이지가 요청과 다르거나 내보낸 파일이 없으면 결과로 표시하지 않는다', async()=>{
  const {canva,chat}=fixture();
  let cancelled;
  canva.prepareTextEdit=async(id,text)=>({...text,page:1,designId:id,transactionId:'draft-1'});
  canva.finishTextEdit=async(id,action)=>{cancelled=[id,action];};
  await assert.rejects(chat(one.url+' 2페이지의 바다를 여름으로 바꿔.',edit({page:2,format:''})),/초안을 확인/);
  assert.deepEqual(cancelled,['draft-1','cancel']);
  canva.exportDesign=async()=>({format:'pdf',urls:[]});
  await assert.rejects(chat(one.url+' PDF로 줘.',files()),/파일을 받지/);
});

test('초안 명시 승인·취소 문장에만 원본 저장 처리 의사를 부여한다',()=>{
  for(const text of ['변경 적용','적용해 줘','이 초안을 저장해 주세요!','approve the draft']) assert.equal(canvaDraftDecision(text),'commit');
  for(const text of ['변경 취소','취소해줘','discard these changes']) assert.equal(canvaDraftDecision(text),'cancel');
  for(const text of ['응','적용해?','저장하면 어떻게 돼?','저장하지 마','파일을 저장하고 새 디자인도 만들어','취소하지 말고 기다려']) assert.equal(canvaDraftDecision(text),null);
});


test('적용 대기 중인 디자인의 후속 PDF는 원본을 따로 명시한 경우에만 내보낸다',async()=>{
  const {chat,calls}=fixture();
  const previous=[{canvaDraftPending:true,sources:[source(one)]}];
  await assert.rejects(chat('PDF로 줘.',files(),previous),/적용 대기/);
  const result=await chat('기존 원본만 PDF로 내보내 줘.',files(),previous);
  assert.equal(result.canvaExport.title,one.title);
  assert.equal(calls.filter(row=>row[0]==='export').length,1);
  previous.push({sources:[]});
  await assert.rejects(chat('아까 그 디자인을 PDF로 줘.',files(),previous),/적용 대기/);
  previous[0].canvaDraftPending=false;
  const earlier=await chat('아까 그 디자인을 PDF로 줘.',files(),previous);
  assert.equal(earlier.canvaExport.title,one.title);
});
