import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createCanvaReadOperations,canvaToolData} from './canva-mcp.mjs';
import {InputError} from './store.mjs';
import {cliEnvironment,spawnProviderCli} from './cli-process.mjs';

const serverName='claude.ai Canva';
const readTools=['search-designs','read-design','get-design','resolve-shortlink','get-export-formats','export-design'];
const editTools=['edit-design','start-editing-transaction','perform-editing-operations','commit-editing-transaction','cancel-editing-transaction'];
const permitted=[...readTools,...editTools];
const qualified=name=>'mcp__claude_ai_Canva__'+name;
const unavailable=()=>new InputError('Claude Code에서 Canva를 연결하고 커넥트에서 다시 확인해 주세요.');
const maxLine=12*1024*1024;

// Claude Code owns the Claude.ai grant. Its stream-JSON control channel calls the MCP
// directly. This process never submits a model prompt or receives OAuth credentials.
async function withClaudeControl(work,spawn) {
  const cwd=await mkdtemp(join(tmpdir(),'workspace-canva-'));
  const args=['-p','--input-format','stream-json','--output-format','stream-json','--verbose',
    '--no-session-persistence','--no-chrome','--disable-slash-commands','--tools','',
    '--allowedTools',...permitted.map(qualified),'--permission-mode','dontAsk',
    '--setting-sources','','--settings','{"disableAllHooks":true}'];
  let child,exit,waiter,failure,partial='';
  function fail(error) {
    failure=error;
    waiter?.reject(error);
    waiter=undefined;
  }
  function onLine(line) {
    if(!line || failure) return;
    if(line.length>maxLine) return fail(unavailable());
    let event;
    try {event=JSON.parse(line);} catch {return fail(unavailable());}
    if(event.type==='control_request') {
      // The bridge never grants another tool, prompts for credentials or executes a host hook.
      child.stdin.write(JSON.stringify({type:'control_response',response:{subtype:'error',
        request_id:event.request_id,error:'Canva 추가 권한을 자동으로 승인할 수 없습니다.'}})+'\n');
    }
    if(event.type!=='control_response' || !waiter || event.response?.request_id!==waiter.id) return;
    const pending=waiter;
    waiter=undefined;
    if(event.response.subtype==='success') pending.resolve(event.response.response || {});
    else pending.reject(new InputError('Claude의 Canva 작업이 허용되지 않았습니다. 계정 연결과 디자인 사용 권한을 확인해 주세요.'));
  }
  async function request(payload) {
    if(failure) throw failure;
    const id=randomUUID();
    const waiting=Promise.withResolvers();
    waiter={id,...waiting};
    const timer=setTimeout(()=>fail(new InputError('Claude의 Canva 연결 응답 시간이 초과됐습니다. 다시 시도해 주세요.')),payload.tool===qualified('export-design')?120_000:35_000);
    try {
      child.stdin.write(JSON.stringify({type:'control_request',request_id:id,request:payload})+'\n');
      return await waiting.promise;
    } finally {clearTimeout(timer);}
  }
  try {
    child=spawn('claude',args,{cwd,env:cliEnvironment(),stdio:['pipe','pipe','ignore'],windowsHide:true});
    exit=new Promise(resolve=>child.once('close',()=>{fail(unavailable());resolve();}));
    child.on('error',()=>fail(unavailable()));
    child.stdin.on('error',()=>fail(unavailable()));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',chunk=>{
      const lines=(partial+chunk).split('\n');
      partial=lines.pop();
      if(partial.length>maxLine) return fail(unavailable());
      for(const line of lines) onLine(line);
    });
    const init=await request({subtype:'initialize'});
    if(!['mcp_call_result_not_for_model_v1','mcp_call_check_permissions_v1'].every(cap=>init.capabilities?.includes(cap))) {
      throw new InputError('Claude Code를 업데이트한 뒤 Canva 연결을 다시 확인해 주세요.');
    }
    const end=Date.now()+12_000;
    let server;
    do {
      const {mcpServers}=await request({subtype:'mcp_status'});
      const candidates=(mcpServers || []).filter(entry=>typeof entry.name==='string' &&
        entry.name.replace(/[^a-zA-Z0-9_-]/g,'_')==='claude_ai_Canva');
      // The control request ultimately addresses a tool by its normalized name.
      // Refuse a local/plugin definition that would make lookup ambiguous.
      if(candidates.some(entry=>entry.name!==serverName || entry.source!=='claudeai' || entry.config?.type!=='claudeai-proxy') ||
          candidates.length>1) throw unavailable();
      server=candidates[0];
      if(server?.status==='connected') break;
      if(server && server.status!=='pending') throw unavailable();
      await delay(300);
    } while(Date.now()<end);
    if(server?.status!=='connected') throw unavailable();
    const tools=(server.tools || []).filter(tool=>readTools.includes(tool.name) && tool.annotations?.readOnly===true ||
      editTools.includes(tool.name) && tool.annotations?.destructive===true && tool.annotations?.readOnly!==true);
    if(!tools.some(t=>t.name==='search-designs')) throw unavailable();
    return await work(tools,async(name,arguments_,intent)=>{
      if(!tools.some(t=>t.name===name)) throw unavailable();
      const reply=await request({subtype:'mcp_call',tool:qualified(name),
        arguments:{...arguments_,user_intent:intent},check_permissions:true,result_not_for_model:true,soft_error_result:true});
      return canvaToolData(reply);
    });
  } finally {
    if(child) {
      child.stdin.end();
      child.kill();
      const force=setTimeout(()=>child.kill('SIGKILL'),1500);
      try {await exit;} finally {clearTimeout(force);}
    }
    await rm(cwd,{recursive:true,force:true});
  }
}

export function createClaudeCanvaBridge({spawn=spawnProviderCli}={}) {
  const session=work=>withClaudeControl(work,spawn);
  const operations=createCanvaReadOperations(session);
  let inflight;
  return {
    ...operations,
    available() {
      // Simultaneous status requests share one CLI startup. A subsequent check sees account changes.
      if(!inflight) inflight=operations.listTools().then(()=>true,()=>false).finally(()=>{inflight=undefined;});
      return inflight;
    },
  };
}
