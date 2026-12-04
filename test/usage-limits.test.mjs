import assert from 'node:assert/strict';
import test from 'node:test';
import {claudeWindows,codexWindows,readQuota} from '../usage-limits.mjs';

test('Codex는 활성 구독 버킷의 실제 기간과 리셋만 표시한다',()=>{
  const weekly={windowDurationMins:10080,usedPercent:35,resetsAt:1800000000};
  const short={windowDurationMins:300,usedPercent:0};
  assert.deepEqual(codexWindows({rateLimits:{primary:short},rateLimitsByLimitId:{codex:{primary:weekly,secondary:weekly},other:{primary:short}}}),
    [{label:'주간',usedPercent:35,resetsAt:'2027-01-15T08:00:00.000Z'}]);
  assert.deepEqual(codexWindows({rateLimits:{primary:short,secondary:{usedPercent:103}}}),[{label:'5시간',usedPercent:0}]);
  assert.deepEqual(codexWindows({rateLimits:{limitId:'other',primary:short}}),[]);
  assert.deepEqual(codexWindows({rateLimits:{primary:null,secondary:null,credits:{balance:'secret'}}}),[]);
});
test('Claude는 모델 호출이 없는 공식 로컬 명령의 사용률과 리셋만 돌려준다',()=>{
  const result={type:'result',local_command:'usage',num_turns:0,duration_api_ms:0,usage:{input_tokens:0},
    result:'Session name: secret\nCurrent session: 8% used · resets Dec 2 at 10:50pm (Asia/Seoul)\nCurrent week (all models): 0% used · resets Dec 5 at 4am (Asia/Seoul)\nCurrent week (Fable): 21% used · resets sensitive account text\nCurrent week (secret entity): 14% used'};
  const limits=[{kind:'session',percent:8,resets_at:'2026-12-02T13:50:00Z'}];
  const rows=[{type:'assistant',usage_report:{session:{name:'private'},rate_limits:{limits}}},result];
  assert.deepEqual(claudeWindows(rows),[{label:'현재 세션',usedPercent:8,resetsAt:'2026-12-02T13:50:00.000Z'},
    {label:'주간 · 전체 모델',usedPercent:0,resetLabel:'Dec 5 at 4am (Asia/Seoul)'},{label:'주간 · Fable',usedPercent:21}]);
  for(const change of [{local_command:undefined},{num_turns:1},{duration_api_ms:300},{usage:{input_tokens:1}}]) assert.deepEqual(claudeWindows([{...result,...change}]),[]);
});
test('ChatGPT 직접 연결은 다른 CLI 계정의 구독 한도를 가져오지 않는다',async()=>{
  const direct=await readQuota('chatgpt');
  assert.deepEqual(direct.windows,[]);
  assert.equal(new URL(direct.manageUrl).hostname,'chatgpt.com');
});
