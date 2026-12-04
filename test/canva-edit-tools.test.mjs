import test from 'node:test';
import assert from 'node:assert/strict';
import {createCanvaEditing} from '../canva-edit-tools.mjs';

const id='DAExampleQA', txn='test-transaction';
const modernNames=['read-design','edit-design','get-export-formats','export-design'];
const legacyNames=['start-editing-transaction','perform-editing-operations','commit-editing-transaction','cancel-editing-transaction'];
const download='https://export-download.canva.com/example';
const field=(text='준비 중',n=1)=>({type:'text',locator_id:'page-element-'+n,textRegions:[{characters:text}]});
const fixed=elements=>({type:'fixed',isEditable:true,elements});
const read=elements=>({transaction:{transaction_id:txn},design_content:{
  pages:[fixed(elements)],page_metadata:{returned_page_indices:[2],total_pages:2,truncated:true}}});
function mock(names,reply) {
  const calls=[];
  const api=createCanvaEditing((work,options)=>{
    assert.equal(options.retryAuth,false);
    return work(names.map(t=>typeof t==='string'?{name:t}:t),async(name,args)=>{
      calls.push({name,args});return reply(name,args);
    });
  });
  return {api,calls};
}
test('Claude의 실제 응답 구조로 한 요소의 문구와 locator를 검증한 뒤 사용자 승인까지 열린 초안을 반환한다',async()=>{
  const {api,calls}=mock(modernNames,(name,args)=>{
    if (name==='read-design') return read([field()]);
    if (args.finalize==='commit') return {status:'committed',transaction_id:txn};
    assert.deepEqual(args.operations,[{type:'replace_text',locator_id:'page-element-1',text:'준비 완료'}]);
    return {status:'edits_unverified',edit_operation_results:[{status:'applied_unverified'}],
      document:{page:fixed([field('준비 완료')]),page_index:2}};
  });
  const draft=await api.prepareTextEdit(id,{from:'준비 중',to:'준비 완료',page:2});
  assert.deepEqual([draft.page,draft.transactionId],[2,txn]);
  assert.deepEqual(calls.map(c=>c.args.finalize),[undefined,'keep_open']);
  assert.deepEqual(await api.finishTextEdit(txn,'commit'),{status:'committed'});
});
test('중복, 미일치, 서식 혼합, 잘못된 편집 결과는 열린 초안을 취소한다',async()=>{
  const mixed=field();mixed.textRegions=[{characters:'준비 '},{characters:'중'}];
  for (const [elements,expected] of [
    [[field(),field('준비 중',2)],/여러 곳/], [[field('다른 문구')],/찾지 못/], [[mixed],/서식/], [[field()],/결과/],
  ]) {
    const {api,calls}=mock(modernNames,(name,args)=>{
      if(name==='read-design') return read(elements);
      if(args.finalize==='cancel') return {status:'cancelled'};
      return {edit_operation_results:[{status:'applied_unverified'}],document:{page:fixed([field('다른 값')]),page_index:2}};
    });
    await assert.rejects(api.prepareTextEdit(id,{from:'준비 중',to:'준비 완료',page:2}),expected);
    assert.equal(calls.at(-1).args.finalize,'cancel');
  }
});
test('페이지를 생략하면 전체 페이지를 열고 범위를 확인한 경우에만 편집한다',async()=>{
  const {api,calls}=mock(modernNames,(name,args)=>{
    if(name==='read-design' && !args.open_transaction) return {design_metadata:{page_count:2}};
    if(name==='read-design') return read([field()]);
    return {status:'cancelled'};
  });
  await assert.rejects(api.prepareTextEdit(id,{from:'준비',to:'완료'}),/일부 페이지/);
  assert.deepEqual(calls[1].args.filter.page_indices,[1,2]);
  assert.equal(calls.at(-1).args.finalize,'cancel');
});
test('직접 연결에서 공식 개별 도구와 그 응답의 요소 ID를 사용한다',async()=>{
  const doc=text=>({pages:[{page_number:2,is_editable:true,is_responsive:false}],richtexts:[
    {element_id:'el',page_index:2,regions:[{type:'character',text}]}]});
  const {api,calls}=mock(legacyNames,(name,args)=>{
    if(name===legacyNames[0]) return {transaction:{id:txn,status:'open'},...doc('준비 중')};
    if(name===legacyNames[1]) {assert.deepEqual(args.operations,[{type:'replace_text',element_id:'el',text:'준비 완료'}]);
      return {...doc('준비 완료'),edit_operation_results:[{status:'success'}]};}
    return {transaction:{id:txn,status:'cancelled'}};
  });
  await api.prepareTextEdit(id,{from:'준비 중',to:'준비 완료',page:2});
  assert.equal((await api.finishTextEdit(txn,'cancel')).status,'cancelled');
  assert.deepEqual(calls.map(c=>c.name),[legacyNames[0],legacyNames[1],legacyNames[3]]);
});
test('Claude 내보내기는 광고된 형식과 신뢰된 다운로드 URL만 반환한다',async()=>{
  const {api,calls}=mock(modernNames,(name,args)=>name==='get-export-formats'?{formats:{pdf:{},mp4:{}}}:
    {job:{status:'success',urls:[download]}});
  assert.deepEqual(await api.exportDesign(id,{format:'pdf'}),{format:'pdf',urls:[download]});
  assert.deepEqual(calls[1].args,{design_id:id,format:{type:'pdf'}});
  await api.exportDesign(id,{format:'mp4'});
  assert.equal(calls.at(-1).args.format.quality,'horizontal_1080p');
  await assert.rejects(api.exportDesign(id,{format:'png'}),/형식/);
  await assert.rejects(api.exportDesign(id,{format:'pdf',pages:[1]}),/페이지를 지정/);
  const corrupt=mock(modernNames,name=>name==='get-export-formats'?{formats:{pdf:{}}}:
    {job:{status:'success',urls:['https://elsewhere.invalid/example']}}).api;
  await assert.rejects(corrupt.exportDesign(id,{format:'pdf'}),/파일/);
});
test('직접 연결의 형식별 스키마에 노출된 페이지 옵션만 전송한다',async()=>{
  const tools=[{name:'export-design',inputSchema:{properties:{format:{oneOf:[{type:'object',properties:{type:{const:'pdf'},pages:{type:'array'}}}]}}}},'get-export-formats'];
  const {api,calls}=mock(tools,n=>n==='get-export-formats' ? {formats:{pdf:{page_numbers:[1,2]}}} : {job:{status:'success',urls:[download]}});
  await api.exportDesign(id,{format:'pdf',pages:[2]});
  assert.deepEqual(calls[1].args.format,{type:'pdf',pages:[2]});
  await assert.rejects(api.exportDesign(id,{format:'pdf',pages:[3]}),/페이지/);
  assert.equal(calls.filter(c=>c.name==='export-design').length,1);
});
