import {InputError} from './store.mjs';

const validId = /^DA[A-Za-z0-9_-]{4,100}$/;
const formats = new Set(['pdf','png','jpg','gif','mp4','pptx']);
const legacy = ['start-editing-transaction','perform-editing-operations','commit-editing-transaction','cancel-editing-transaction'];
const has = (tools,name) => tools.some(tool => tool.name===name);
const fail = message => { throw new InputError(message); };
const checkedId = id => typeof id==='string' && validId.test(id) ? id : fail('Canva 디자인 ID를 확인해 주세요.');
const validPage = page => Number.isSafeInteger(page) && page>0;
const transactionId = result => result?.transaction?.transaction_id || result?.transaction?.id || result?.transaction_id;
const validTransaction = id => typeof id==='string' && id.length>0 && id.length<=8000 && !/\s/u.test(id);
const unavailable = () => fail('연결한 Canva 계정에서 이 편집 도구를 제공하지 않습니다.');

function modernEditing(tools) {
  if (has(tools,'read-design') && has(tools,'edit-design')) return true;
  if (legacy.every(name=>has(tools,name))) return false;
  return unavailable();
}

function contents(result,modern) {
  if (!modern) return (result.richtexts || []).map(item => {
    const page=result.pages?.find(p=>p.page_number===item.page_index);
    return {id:item.element_id,page:item.page_index,text:(item.regions || []).map(x=>x.text || '').join(''),
      editable:page?.is_editable===true && page.is_responsive===false && item.regions?.length===1};
  });
  const doc=result.design_content || result.document;
  const pages=doc?.pages || (doc?.page ? [doc.page] : []);
  const indexes=doc?.page_metadata?.returned_page_indices || result.page_metadata?.map(p=>p.page_number) || [doc?.page_index];
  const rows=[];
  for (const [index,page] of pages.entries()) {
    function visit(element,locked) {
      const inheritedLock=locked || element.isLocked===true;
      if (Array.isArray(element.textRegions)) rows.push({id:element.locator_id,page:indexes[index],
        text:element.textRegions.map(region=>region.characters || '').join(''),
        editable:element.type==='text' && !inheritedLock && page.type==='fixed' && page.isEditable===true && element.textRegions.length===1});
      for (const child of element.elements || element.children || []) visit(child,inheritedLock);
    }
    for (const element of page.elements || []) visit(element,false);
  }
  return rows;
}

async function finalize(tools,call,txn,action) {
  const modern=modernEditing(tools);
  const result=await call(modern?'edit-design':action+'-editing-transaction',
    {transaction_id:txn,...(modern?{finalize:action}:{})},action==='commit'?'사용자가 확인한 Canva 편집 초안 저장':'Canva 편집 초안 취소');
  const expected=action==='commit'?'committed':'cancelled';
  const status=result.transaction?.status || result.status;
  if ((transactionId(result) && transactionId(result)!==txn) || (status!==expected && !(action==='cancel' && status==='canceled')))
    fail('Canva에서 편집의 최종 상태를 확인하지 못했습니다. 원본 디자인을 확인해 주세요.');
  return {status:expected};
}

async function readForEdit(tools,call,id,page,modern) {
  if (!modern) return call(legacy[0],{design_id:id},'명시한 Canva 문구의 편집 초안 열기');
  let indices=[page];
  if (!page) {
    const meta=await call('read-design',{design_id:id,filter:{fields:['design_metadata']}},'편집 대상을 찾을 디자인 페이지 수 확인');
    const count=meta.design_metadata?.page_count;
    if (!validPage(count) || count>20) fail('바꿀 문구가 있는 페이지 번호를 함께 알려 주세요.');
    indices=Array.from({length:count},(_,i)=>i+1);
  }
  return call('read-design',{design_id:id,open_transaction:true,
    filter:{fields:['page_metadata','design_content'],page_indices:indices}},'요청받은 Canva 페이지에서 원문을 찾아 편집 초안 열기');
}

export function createCanvaEditing(session) {
  return {
    prepareTextEdit(target,{from,to,page}={}) {
      const id=checkedId(target);
      if (typeof from!=='string' || typeof to!=='string' || !from.trim() || !to.trim() || from===to ||
          Math.max(from.length,to.length)>2500 || (page!=null && page!==0 && !validPage(page)))
        fail('기존 문구와 새 문구, 페이지 번호를 확인해 주세요.');
      return session(async(tools,call)=>{
        const modern=modernEditing(tools);
        const opened=await readForEdit(tools,call,id,page,modern);
        const txn=transactionId(opened);
        if (!validTransaction(txn)) fail('Canva에서 편집 초안을 열지 못했습니다.');
        try {
          const coverage=opened.design_content?.page_metadata;
          if (!page && coverage && (coverage.truncated || (validPage(coverage.total_pages) &&
              new Set(coverage.returned_page_indices || []).size!==coverage.total_pages)))
            fail('일부 페이지만 열렸습니다. 바꿀 문구의 페이지 번호를 알려 주세요.');
          const matches=contents(opened,modern).filter(row=>(!page || row.page===page) && row.text.includes(from));
          if (!matches.length) fail('지정한 문구를 찾지 못했습니다. 원문과 페이지를 확인해 주세요.');
          const item=matches[0];
          if (matches.length!==1 || item.text.indexOf(from)!==item.text.lastIndexOf(from))
            fail('같은 문구가 여러 곳에 있습니다. 페이지 번호와 더 긴 원문을 알려 주세요.');
          if (!item.id || !validPage(item.page) || !item.editable)
            fail('이 문구는 잠겨 있거나 여러 서식으로 구성되어 있습니다. 고정 페이지의 한 가지 서식 텍스트를 선택해 주세요.');
          const text=item.text.replace(from,()=>to);
          const operation={type:'replace_text',[modern?'locator_id':'element_id']:item.id,text};
          const edited=await call(modern?'edit-design':legacy[1],{transaction_id:txn,page_index:item.page,
            operations:[operation],is_empty:false,is_editable:true,is_responsive:false,...(modern?{finalize:'keep_open'}:{})},
            '지정한 한 곳의 문구를 바꾸고 적용 전 편집 결과 확인');
          const ops=edited.edit_operation_results || [];
          const result=contents(edited,modern).find(row=>row.id===item.id && row.page===item.page);
          if (ops.length!==1 || !['success','applied_unverified'].includes(ops[0].status) || result?.text!==text)
            fail('Canva 편집 결과에서 새 문구를 확인하지 못했습니다.');
          return {transactionId:txn,designId:id,url:'https://www.canva.com/design/'+id+'/edit',page:item.page,from,to};
        } catch(error) {
          try {await finalize(tools,call,txn,'cancel');}
          catch {fail('편집을 완료하지 못했고 Canva의 초안 취소 응답도 확인되지 않았습니다. 원본에서 확인해 주세요.');}
          throw error;
        }
      },{retryAuth:false});
    },
    finishTextEdit(txn,action) {
      if (!validTransaction(txn) || !['commit','cancel'].includes(action)) fail('Canva 편집 초안과 처리 방법을 확인해 주세요.');
      return session((tools,call)=>finalize(tools,call,txn,action),{retryAuth:false});
    },
    exportDesign(target,{format,pages}={}) {
      const id=checkedId(target);
      if (!formats.has(format) || (pages!==undefined && (!Array.isArray(pages) || pages.length>100 || !pages.every(validPage))))
        fail('Canva 내보내기 형식과 페이지 번호를 확인해 주세요.');
      return session(async(tools,call)=>{
        const tool=tools.find(t=>t.name==='export-design');
        if (!tool || !has(tools,'get-export-formats')) fail('연결한 Canva 계정에서 내보내기를 제공하지 않습니다.');
        const requested=[...new Set(pages || [])];
        const properties=tool.inputSchema?.properties || {};
        const spec=properties.format;
        const variants=spec?.oneOf || spec?.anyOf || (spec ? [spec] : []);
        const variant=variants.find(option=>{const type=option.properties?.type;return type?.const===format || type?.enum?.includes(format);});
        const topPages=Object.hasOwn(properties,'pages');
        const formatPages=Boolean(variant?.properties?.pages || spec?.properties?.pages);
        if (requested.length && !topPages && !formatPages)
          fail('현재 Canva 연결에서는 페이지를 지정해 내보낼 수 없습니다. 전체 디자인 내보내기를 요청해 주세요.');
        const supported=await call('get-export-formats',{design_id:id},'선택한 Canva 디자인의 내보내기 형식 확인');
        if (!Object.hasOwn(supported.formats || {},format)) fail('Canva에서 이 디자인을 요청한 형식으로 내보낼 수 없습니다.');
        const allowed=supported.formats[format]?.page_numbers;
        if (Array.isArray(allowed) && requested.some(n=>!allowed.includes(n))) fail('요청한 페이지에서 이 내보내기 형식을 사용할 수 없습니다.');
        const quality=format==='jpg'?85:format==='mp4'?'horizontal_1080p':undefined;
        const flat=spec?.type==='string' || Array.isArray(spec?.enum) && spec.enum.includes(format);
        const formatArg=flat ? format : {type:format,...(quality===undefined?{}:{quality}),...(requested.length && formatPages?{pages:requested}:{})};
        const result=await call('export-design',{design_id:id,format:formatArg,
          ...(flat && quality!==undefined && properties.quality?{quality}:{}),...(requested.length && !formatPages?{pages:requested}:{})},'선택한 Canva 디자인을 요청받은 파일 형식으로 내보내기');
        const job=result.job;
        if (job?.status!=='success' || !Array.isArray(job.urls) || !job.urls.length ||
            !job.urls.every(value=>{try {const u=new URL(value);return u.protocol==='https:' && u.hostname==='export-download.canva.com' &&
              !u.port && !u.username && !u.password && !u.hash;}catch {return false;}}))
          fail('Canva에서 다운로드할 파일을 확인하지 못했습니다.');
        return {format,urls:job.urls};
      },{retryAuth:false});
    },
  };
}
