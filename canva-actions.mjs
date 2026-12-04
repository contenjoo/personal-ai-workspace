import {randomUUID} from 'node:crypto';
import {openStore, getTask, InputError} from './store.mjs';
import {materializeCanvaExport} from './canva-export.mjs';
import {discardArtifacts} from './work-files.mjs';

const messages = {
  committing:'Canva에 변경 적용을 요청했습니다. 원본에서 저장 결과를 확인할 수 있습니다.',
  cancelling:'Canva에 취소를 요청했습니다. 원본에서 상태를 확인할 수 있습니다.',
  unknown:'Canva가 최종 상태를 확인해 주지 않았습니다. 원본 디자인에서 변경 내용을 확인하세요.',
  saved:'변경 사항을 Canva 원본에 저장했습니다.',
  cancelled:'편집 초안을 취소했습니다.',
  exporting:'변경 사항을 저장했습니다. 내보낸 파일을 가져오는 중입니다.',
  export_failed:'변경 사항은 Canva 원본에 저장했습니다. 파일 받기를 다시 시도할 수 있습니다.',
  exported:'변경 사항을 Canva 원본에 저장하고 내보낸 파일을 이 대화에 첨부했습니다.',
};

// Compare the entire previous state so a second window or process cannot claim the same edit.
function transition(task, state, extra={}, files) {
  const current = task.canvaDraft;
  const next = {state,format:current.format,...extra};
  const sql = "UPDATE tasks SET data=json_set(data,'$.canvaDraft',json(?),'$.body',?" +
    (files ? ",'$.artifacts',json(?)" : '') + ") WHERE id=? AND json_extract(data,'$.canvaDraft')=json(?)";
  const updated = openStore().prepare(sql).run(JSON.stringify(next),messages[state],
    ...(files ? [JSON.stringify(files)] : []),task.id,JSON.stringify(current));
  return updated.changes ? getTask(task.id) : null;
}

export async function finishCanvaTask(id, action, canva, materialize=materializeCanvaExport) {
  if (!['commit','cancel','export'].includes(action)) throw new InputError('Canva 변경 적용, 취소 또는 파일 받기를 선택하세요.');
  let task=getTask(id);
  const row=openStore().prepare('SELECT payload FROM canva_drafts WHERE task_id=?').get(id);
  if (!row || !task?.canvaDraft) throw new InputError('적용할 Canva 초안을 찾을 수 없습니다.');
  const draft=JSON.parse(row.payload);
  if (task.canvaDraft.state==='pending') {
    if(action==='export') throw new InputError('먼저 편집 초안을 적용하거나 취소하세요.');
    task=transition(task,action==='commit' ? 'committing' : 'cancelling');
    if (!task) throw new InputError('다른 창에서 작업 중입니다. 대화를 다시 열어 주세요.');
    try {
      const result=await canva.finishTextEdit(draft.transactionId,action);
      const expected=action==='commit' ? ['committed','saved','success'] : ['cancelled','canceled','discarded','success'];
      if (!expected.includes(result?.status)) throw new Error('Canva did not confirm the transaction');
    } catch {
      return transition(task,'unknown') || getTask(id);
    }
    task=transition(task,action==='commit'?'saved':'cancelled') || getTask(id);
  }
  const {state,retryAfter}=task.canvaDraft;
  const staleExport=state==='exporting' && action==='export' && retryAfter<=Date.now();
  if (action==='cancel' || !draft.format || (!staleExport && !['saved','export_failed'].includes(state))) return task;
  // An interrupted download may be restarted after the export lease expires. Saving the edit is never repeated.
  const claim=transition(task,'exporting',{operation:randomUUID(),retryAfter:Date.now()+15*60_000});
  if (!claim) return getTask(id);
  try {
    const result=await canva.exportDesign(draft.designId,{format:draft.format,...(draft.pages?{pages:draft.pages}:{})});
    const files=await materialize({title:draft.title,format:draft.format,urls:result.urls});
    const done=transition(claim,'exported',{},files.map(({id,name,kind,size})=>({id,name,kind,size})));
    if (done) return done;
    await discardArtifacts(files);
  } catch {transition(claim,'export_failed');}
  return getTask(id);
}
