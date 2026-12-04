import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createCanvaWorkspace} from '../canva-workspace.mjs';

test('편집 권한, 초안 재시작 복구, 중복 저장과 연결 변경을 검사한다',async t=>{
  const home=await mkdtemp(join(tmpdir(),'canva-transaction-'));
  process.env.GYEOT_HOME=home;
  t.after(()=>rm(home,{recursive:true,force:true}));
  let contentAuthorized=false;
  const oauth={status:()=>({connected:true,contentAuthorized}),disconnect(){}};
  const calls=[];
  const provider={listTools:async()=>['read-design'],available:async()=>true,
    prepareTextEdit:async(_,options)=>({transactionId:options.txn}),
    finishTextEdit:async(txn,action)=>{calls.push({txn,action});return {status:'committed'};},
    exportDesign:async()=>({urls:['test']})};
  const bridge={...provider};
  const api=createCanvaWorkspace({oauth,remote:provider,bridge});
  await assert.rejects(api.prepareTextEdit('id',{txn:'one'}),/권한을 추가/);
  assert.throws(()=>api.exportDesign('id',{format:'pdf'}),/권한을 추가/);
  contentAuthorized=true;
  await api.prepareTextEdit('id',{txn:'one'});
  const another=createCanvaWorkspace({oauth,remote:provider,bridge});
  assert.deepEqual(await another.finishTextEdit('one','commit'),{status:'committed'});
  await assert.rejects(api.finishTextEdit('one','commit'),/찾을 수/);
  await api.prepareTextEdit('id',{txn:'two'});
  await api.useClaude();
  await assert.rejects(another.finishTextEdit('two','commit'),/찾을 수/);
  assert.deepEqual(calls,[{txn:'one',action:'commit'}]);
});
