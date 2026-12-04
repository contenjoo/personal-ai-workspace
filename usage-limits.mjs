import {createInterface} from 'node:readline';
import {tmpdir} from 'node:os';
import {readGeminiUsage} from './gemini-provider.mjs';
import {cliEnvironment,runCli,spawnProviderCli} from './cli-process.mjs';

const manageUrls={
  codex:'https://chatgpt.com/codex/settings/usage',
  claude:'https://claude.ai/settings/usage',
  chatgpt:'https://chatgpt.com/#settings/Account',
};
const percent=n=>Number.isFinite(n) && n>=0 && n<=100;
function dateIso(value) {
  const date=new Date(value);
  return Number.isFinite(date.getTime())?date.toISOString():undefined;
}
function windowLabel(minutes,fallback) {
  if (!Number.isSafeInteger(minutes) || minutes<=0) return fallback;
  if (minutes===10080) return '주간';
  if (minutes%1440===0) return minutes/1440+'일';
  if (minutes%60===0) return minutes/60+'시간';
  return minutes+'분';
}
export function codexWindows(result) {
  const snapshot=result?.rateLimitsByLimitId?.codex || result?.rateLimits;
  if (!snapshot || snapshot.limitId && snapshot.limitId!=='codex') return [];
  const windows=[];
  for (const [field,fallback] of [['primary','기본 구간'],['secondary','보조 구간']]) {
    const data=snapshot[field];
    if (!data || !percent(data.usedPercent)) continue;
    const label=windowLabel(data.windowDurationMins,fallback);
    const resetsAt=Number.isSafeInteger(data.resetsAt) && data.resetsAt>0 ? dateIso(data.resetsAt*1000) : undefined;
    if (!windows.some(row=>row.label===label && row.usedPercent===data.usedPercent && row.resetsAt===resetsAt)) {
      windows.push({label,usedPercent:data.usedPercent,...(resetsAt?{resetsAt}:{})});
    }
  }
  return windows;
}

function readCodex() {
  return new Promise((resolve,reject)=>{
    const child=spawnProviderCli('codex',['app-server','--listen','stdio://'],{
      cwd:tmpdir(),env:cliEnvironment(),stdio:['pipe','pipe','ignore'],windowsHide:true,
    });
    const lines=createInterface({input:child.stdout});
    let complete=false,initialized=false,size=0;
    function finish(value) {
      if (complete) return;
      complete=true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      child.kill();
      if (value) resolve(codexWindows(value));
      else reject(new Error('Codex 사용 한도 응답을 받지 못했습니다.'));
    }
    function send(method,params,id) {
      child.stdin.write(JSON.stringify({method,...(params?{params}:{}),...(id?{id}:{})})+'\n');
    }
    const timer=setTimeout(()=>finish(),14000);
    child.stdin.on('error',()=>finish());
    child.once('error',()=>finish());
    child.once('close',()=>finish());
    child.stdout.on('data',chunk=>{
      size+=chunk.length;
      if (size>512*1024) finish();
    });
    lines.on('line',line=>{
      if (complete) return;
      let message;
      try {message=JSON.parse(line);} catch {return finish();}
      if (message.id===1 && !initialized) {
        if (!message.result || message.error) return finish();
        initialized=true;
        send('initialized');
        send('account/rateLimits/read',{excludeResetCreditDetails:true},2);
      } else if (message.id===2 && initialized) finish(message.result);
    });
    send('initialize',{clientInfo:{name:'personal_agent_workspace',title:'개인 AI 작업실',version:'1.0'}},1);
  });
}

function supportedClaudeVersion(output) {
  const m=String(output).trim().match(/^(\d+)\.(\d+)\.(\d+)(?:\s|$)/u);
  return m && (Number(m[1])>2 || Number(m[1])===2 && (Number(m[2])>1 || Number(m[2])===1 && Number(m[3])>=273));
}
const modelLabels=new Map(['Opus','Sonnet','Haiku','Fable','Mythos'].map(name=>[name.toLowerCase(),name]));
export function claudeWindows(rows) {
  const outcome=rows.findLast(row=>row?.type==='result');
  if (outcome?.local_command!=='usage' || outcome.num_turns!==0 || outcome.duration_api_ms!==0 || outcome.is_error ||
      (outcome.usage?.input_tokens || outcome.usage?.output_tokens)) return [];
  const limits=rows.findLast(row=>row?.usage_report)?.usage_report?.rate_limits?.limits;
  const windows=[];
  const seen=new Set();
  for (const line of String(outcome.result || '').split(/\r?\n/u)) {
    const m=line.trim().match(/^Current (session|week)(?: \(([A-Za-z ]{1,25})\))?: (\d+(?:\.\d+)?)% used(?:\s*·\s*resets (.+))?$/iu);
    if (!m) continue;
    const usedPercent=Number(m[3]);
    if (!percent(usedPercent)) continue;
    const scope=m[2]?.toLowerCase().replace(/ only$/,'');
    const modelName=modelLabels.get(scope);
    if (scope && scope!=='all models' && !modelName) continue;
    const weekly=m[1].toLowerCase()==='week';
    const kind=weekly?(modelName?'weekly_scoped':'weekly_all'):'session';
    const label=weekly?(modelName?'주간 · '+modelName:'주간 · 전체 모델'):'현재 세션';
    if (seen.has(label)) continue;
    seen.add(label);
    const matches=Array.isArray(limits)?limits.filter(row=>row.kind===kind && row.percent===usedPercent):[];
    const match=matches.length===1?matches[0]:null;
    const resetsAt=typeof match?.resets_at==='string' && /^\d{4}-\d\d-\d\dT/u.test(match.resets_at)?dateIso(match.resets_at):undefined;
    // Human-facing fallback contains only a printed date, time and optional IANA zone.
    const resetLabel=/^(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+at\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)(?:\s+\([A-Za-z_]+(?:\/[A-Za-z_+-]+){0,2}\))?$/iu.test(m[4] || '')?m[4]:undefined;
    windows.push({label,usedPercent,...(resetsAt?{resetsAt}:resetLabel?{resetLabel}:{})});
  }
  return windows;
}

export function geminiWindows(groups) {
  const windows=[];
  for (const group of Array.isArray(groups) ? groups : []) {
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      if (!/^gemini-/.test(bucket?.id || '')) continue;
      const fraction=bucket.remaining_fraction;
      if (!Number.isFinite(fraction) || fraction<0 || fraction>1) continue;
      const label={weekly:'주간', '5h':'5시간', daily:'일간'}[bucket.window] || 'Gemini';
      const resetsAt=typeof bucket.reset_time==='string' && dateIso(bucket.reset_time);
      windows.push({label,usedPercent:Math.round((1-fraction)*100),...(resetsAt?{resetsAt}:{})});
    }
  }
  return windows;
}

export async function readQuota(providerId) {
  const manageUrl=manageUrls[providerId];
  if (providerId==='chatgpt') return {windows:[],manageUrl,detail:'ChatGPT 직접 연결의 구독 한도는 계정 설정에서 확인할 수 있습니다.'};
  if (providerId==='gemini') {
    try {
      const windows=geminiWindows(await readGeminiUsage());
      return {windows,...(!windows.length?{detail:'Google에서 이 계정의 Gemini 사용 한도 수치를 제공하지 않았습니다.'}:{})};
    } catch {return {windows:[],detail:'Google 사용 한도를 읽지 못했습니다. 연결 상태를 확인해 주세요.'};}
  }
  if (!['claude','codex'].includes(providerId)) return {windows:[],detail:'사용 한도를 제공하지 않는 연결입니다.'};
  try {
    let windows;
    if (providerId==='codex') windows=await readCodex();
    else {
      const version=await runCli('claude',['--version'],{timeout:5000});
      if (version.code!==0 || !supportedClaudeVersion(version.stdout)) {
        return {windows:[],manageUrl,detail:'로컬 사용 한도 조회에는 Claude Code 2.1.273 이상이 필요합니다.'};
      }
      const result=await runCli('claude',['-p','--no-session-persistence','--tools','','--strict-mcp-config',
        '--setting-sources','','--settings','{"disableAllHooks":true}','--max-turns','1','--verbose','--output-format','stream-json','/usage'],{timeout:20000});
      if (result.code!==0) throw new Error('usage unavailable');
      windows=claudeWindows(result.stdout.split(/\r?\n/u).filter(Boolean).map(line=>JSON.parse(line)));
    }
    return {windows,manageUrl,...(!windows.length?{detail:'연결한 계정에서 사용 한도 수치를 제공하지 않았습니다.'}:{})};
  } catch {
    return {windows:[],manageUrl,detail:'구독 사용 한도를 읽지 못했습니다. 계정 설정에서 확인해 주세요.'};
  }
}
