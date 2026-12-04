import {mkdir,mkdtemp,readFile,readdir,rm,stat,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {antigravityExecutable} from './tool-paths.mjs';
import {cliEnvironment,runCli} from './cli-process.mjs';

const helpFlags=['--settings','--agent','--json-schema','--disable-slash-commands','--input-format','--output-format'];
const strictSettings={toolPermission:'strict',agentMode:'',useG1Credits:false,enableTerminalSandbox:true,
  permissions:{deny:['command(*)','unsandboxed(*)','read_file(*)','write_file(*)','read_url(*)','execute_url(*)','mcp(*)']}};
let checkedBinary,usageCache,modelCache;

export async function findGeminiCli() {
  try {
    const path=antigravityExecutable();
    const file=await stat(path);
    const signature=[path,file.dev,file.ino,file.size,file.mtimeMs].join(':');
    if (checkedBinary?.signature===signature) return checkedBinary.path;
    const result=await runCli(path,['--help']);
    if (result.code!==0 || !result.output.includes('Usage of agy:') ||
        !helpFlags.every(flag=>result.output.includes(flag)) || !/^\s*usage\s+Show account quota usage/m.test(result.output)) return null;
    checkedBinary={signature,path};
    return path;
  } catch {return null;}
}

async function config(path) {
  try {
    const file=await stat(path);
    if (!file.isFile() || file.size>1024*1024) throw Error('Invalid CLI configuration');
    const raw=(await readFile(path,'utf8')).trim();
    return raw?JSON.parse(raw):{};
  } catch (error) {if (error.code==='ENOENT') return {};throw error;}
}

async function safeAccountHome(home) {
  // External plugins and hooks may start independently before a model asks to use a tool.
  // A configured personal installation keeps its settings; use a separate official login.
  const root=join(home,'.gemini');
  try {
    const cli=await config(join(root,'antigravity-cli','settings.json'));
    const shared=await config(join(root,'config','config.json'));
    if (cli.modelProvider || cli.gcp?.project || cli.statusLine?.command || cli.customModelsConfig?.length ||
        shared.userSettings?.enableAdc) return false;
    for (const dir of ['config','antigravity','antigravity-cli']) {
      const base=join(root,dir);
      const mcp=await config(join(base,'mcp_config.json'));
      if (Object.values(mcp.mcpServers || {}).some(item=>item?.disabled!==true)) return false;
      for (const name of ['hooks.json','plugins.json']) {
        const settings=await config(join(base,name));
        if (Object.values(settings).some(value=>value && (typeof value!=='object' || Object.keys(value).length))) return false;
      }
      try {if ((await readdir(join(base,'plugins'))).length) return false;}
      catch(error) {if (error.code!=='ENOENT') throw error;}
    }
    return true;
  } catch {return false;}
}

export async function geminiLoginEnvironment() {
  const original=homedir();
  const profile=join(process.env.GYEOT_HOME || join(original,'.gyeot'),'gemini-account');
  let dedicated=false;
  try {dedicated=(await stat(profile)).isDirectory();} catch(error) {if (error.code!=='ENOENT') throw error;}
  const env={...cliEnvironment(),AGY_CLI_DISABLE_AUTO_UPDATE:'true'};
  if (process.platform==='linux') {
    for (const name of ['DBUS_SESSION_BUS_ADDRESS','XDG_RUNTIME_DIR']) if (process.env[name]) env[name]=process.env[name];
  }
  if (!dedicated && await safeAccountHome(original)) return env;
  await mkdir(profile,{recursive:true,mode:0o700});
  if (!await safeAccountHome(profile)) throw Error('작업실 전용 Gemini 프로필에 외부 도구 설정이 있어 연결할 수 없습니다.');
  return {...env,HOME:profile,USERPROFILE:profile,XDG_CONFIG_HOME:join(profile,'.config'),XDG_DATA_HOME:join(profile,'.local','share'),
    ...(process.platform==='win32'?{APPDATA:join(profile,'AppData','Roaming'),LOCALAPPDATA:join(profile,'AppData','Local')}:{})};
}

export function geminiModels(stdout) {
  const choices=new Map();
  for (const line of stdout.split(/\r?\n/)) {
    const [id,label]=line.trim().split('\t');
    if (/^gemini-[a-z\d][a-z\d._-]{0,92}$/i.test(id) && typeof label==='string' &&
        /^Gemini [a-z\d .()+_-]{1,90}$/i.test(label) && !/orchestrat/i.test(id+' '+label)) choices.set(id,{id,label});
  }
  return [...choices.values()];
}

async function catalog(path,env) {
  const key=path+'\n'+env.HOME;
  if (modelCache?.key===key && Date.now()<modelCache.until) return modelCache.pending;
  const pending=(async()=>{
    const result=await runCli(path,['models'],{env,timeout:15000});
    if (result.code!==0) throw Error('Gemini 모델 목록을 확인할 수 없습니다.');
    const models=geminiModels(result.stdout);
    if (!models.length) throw Error('이 계정에 표시된 Gemini 모델이 없습니다.');
    return models;
  })();
  modelCache={key,until:Date.now()+15_000,pending};
  try {return await pending;} catch(error) {if (modelCache?.pending===pending) modelCache=undefined;throw error;}
}

export async function readGeminiUsage() {
  const path=await findGeminiCli();if (!path) throw Error('공식 Antigravity CLI를 설치하거나 업데이트해 주세요.');
  const env=await geminiLoginEnvironment();
  const key=path+'\n'+env.HOME;
  if (usageCache?.key===key && Date.now()<usageCache.until) return usageCache.pending;
  const pending=(async()=>{
    const result=await runCli(path,['usage','--json'],{env,timeout:15000});
    let envelope;
    try {envelope=JSON.parse(result.stdout);} catch {}
    if (result.code!==0 || envelope?.status!=='SUCCESS' || envelope.command?.name!=='usage' ||
        !Array.isArray(envelope.command.data?.groups)) throw Error('Antigravity CLI에 개인 Google 계정으로 로그인한 뒤 다시 확인해 주세요.');
    return envelope.command.data.groups;
  })();
  usageCache={key,until:Date.now()+10_000,pending};
  try {return await pending;} catch(error) {if (usageCache?.pending===pending) usageCache=undefined;throw error;}
}

export async function geminiProvider() {
  const state={id:'gemini',label:'Gemini · Antigravity CLI',available:false,installed:false,loginCommand:'agy'};
  const path=await findGeminiCli();
  if (!path) return {...state,detail:'공식 Google Antigravity CLI를 설치하거나 최신 버전으로 업데이트해 주세요.'};
  try {
    await readGeminiUsage();
    const choices=await catalog(path,await geminiLoginEnvironment());
    return {...state,installed:true,available:true,models:[{id:'',label:'Gemini 자동 선택'},...choices],
      detail:'이 컴퓨터의 Antigravity CLI에 연결된 Google 계정을 사용합니다.'};
  } catch (error) {
    return {...state,installed:true,detail:error.message.startsWith('작업실 전용 Gemini')?error.message:
      '개인 Google 계정으로 Antigravity CLI에 로그인한 뒤 연결과 사용량을 다시 확인해 주세요.'};
  }
}

export async function requestGemini(instructions,payload,schema,model,onUsage,run=runCli) {
  const path=await findGeminiCli();
  if (!path) throw Error('공식 Antigravity CLI를 설치하거나 업데이트해 주세요.');
  const env=await geminiLoginEnvironment();
  await readGeminiUsage();
  const choices=await catalog(path,env);
  const selected=model?choices.find(row=>row.id===model):choices[0];
  if (!selected) throw Error('이 계정의 목록에서 Gemini 모델을 다시 선택해 주세요.');
  const cwd=await mkdtemp(join(tmpdir(),'workspace-gemini-'));
  try {
    const name='workspace-planner-'+randomUUID();
    const folder=join(cwd,'.agents','agents');await mkdir(folder,{recursive:true,mode:0o700});
    const persona=['---','name: '+name,'description: Produce a structured text response.','mainAgent: true','subagent: false',
      'tools: [finish]','skills: []','plugins: []','mcpServers: []','commandExecutionPolicy: "off"','---',
      'Respond only in structured JSON. Do not call tools or delegate tasks.'].join('\n');
    await writeFile(join(folder,name+'.md'),persona,{mode:0o600});
    const schemaPath=join(cwd,'response-schema.json');await writeFile(schemaPath,JSON.stringify(schema),{mode:0o600});
    const args=['--agent',name,'--settings',JSON.stringify(strictSettings),'--disable-slash-commands','--sandbox',
      '--model',selected.id,'--input-format','stream-json','--output-format','stream-json','--json-schema',schemaPath,'--print-timeout','110s'];
    const content=[instructions,'Return only a JSON object matching this schema:',JSON.stringify(schema),
      'Input:',JSON.stringify(payload)].join('\n');
    const input=JSON.stringify({event:'user',message:{content}})+'\n';
    let initialized=false,reply;
    // The CLI advertises its permission mode before receiving the user's prompt.
    const onProtocolEvent=event=>{
      if (event.event==='init') {
        if (initialized || event.init?.permission_mode!=='strict' || event.init?.agent!==name) throw Error('Unexpected session');
        initialized=true;
        return true;
      }
      if ((event.step_update?.step_type==='tool' && event.step_update.tool_name!=='finish') ||
           event.step_update?.subagent_info) throw Error('Unexpected tool use');
      if (event.event==='result') reply=event.result;
      return false;
    };
    const result=await run(path,args,{cwd,env,input,onProtocolEvent,timeout:120000});
    if (reply?.usage) onUsage?.(reply.usage);
    if (result.code!==0 || reply?.status!=='SUCCESS') throw Error('Gemini가 응답을 완료하지 못했습니다. Antigravity 로그인·사용량·네트워크를 확인해 주세요.');
    if (!initialized) throw Error('Gemini가 텍스트 전용 모드에서 응답했는지 확인할 수 없습니다.');
    const value=reply.structured_output;
    if (!value || typeof value!=='object' || Array.isArray(value)) throw Error('Gemini의 구조화된 결과를 읽을 수 없습니다.');
    return value;
  } finally {await rm(cwd,{recursive:true,force:true});}
}
