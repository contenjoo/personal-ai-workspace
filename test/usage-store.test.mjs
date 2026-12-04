import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {workspaceUsage,measureCall,codexCounts,claudeCounts,responseCounts} from '../usage-store.mjs';
import {createUsageReport} from '../usage-report.mjs';

test('작업실 집계는 공급자별로 실제 측정한 토큰과 시도 횟수를 유지한다',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'workspace-usage-'));
  process.env.GYEOT_HOME=directory;
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const sample={input_tokens:2,cache_read_input_tokens:8,cache_creation_input_tokens:3,output_tokens:5};
  assert.deepEqual(claudeCounts(sample),{input:13,output:5});
  assert.deepEqual(responseCounts(sample),{input:2,output:5});
  const event=JSON.stringify({type:'turn.completed',usage:{input_tokens:12,output_tokens:3,cached_input_tokens:8}});
  assert.deepEqual(codexCounts([event,'unrelated',event].join('\n')),{input:24,output:6});
  assert.equal(codexCounts(''),undefined);
  assert.equal(responseCounts({input_tokens:-1,output_tokens:3}),undefined);
  await Promise.all([measureCall('claude',async note=>note(claudeCounts(sample))),
    measureCall('claude',async note=>note({input:0,output:0}))]);
  await assert.rejects(measureCall('claude',async()=>{throw Error('offline');}),/offline/);
  const tally=workspaceUsage('claude');
  assert.deepEqual([tally.calls,tally.measuredCalls,tally.inputTokens,tally.outputTokens],[3,2,13,5]);
  assert.ok(Date.parse(tally.since));
  assert.equal(workspaceUsage('codex').calls,0);
  const requests=[];
  const report=createUsageReport(async()=>[{id:'claude',label:'Claude',available:true},{id:'chatgpt',label:'ChatGPT',available:false}],
    async id=>{requests.push(id);return {windows:[{label:'주간',usedPercent:0}]};});
  const [a,b]=await Promise.all([report(),report()]);
  assert.deepEqual(requests,['claude']);
  assert.deepEqual(a,b);
  assert.equal(a.providers[0].windows[0].usedPercent,0);
  assert.deepEqual(a.providers[1].windows,[]);
});
