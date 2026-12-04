import {constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {lstat,open,readdir,realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename,join,resolve,win32} from 'node:path';
import {InputError} from './store.mjs';

const uuid='[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}';
const sessionName=new RegExp('^('+uuid+')\\.jsonl$','i');
const rolloutName=new RegExp('^rollout-\\d{4}-\\d\\d-\\d\\dT[\\d-]+-('+uuid+')\\.jsonl$','i');
const sourceId=new RegExp('^(codex|claude|gemini):('+uuid+')$','i');
const absent=err=>['ENOENT','ENOTDIR','ELOOP','EACCES','EPERM'].includes(err.code);
const badSource=()=>new InputError('선택한 로컬 대화를 찾을 수 없습니다. 목록을 새로고침해 주세요.');
const mib=1024*1024;
// Import either returns every supported public text message or reports an explicit limit.
export const LOCAL_HISTORY_LIMITS=Object.freeze({fileBytes:1024*mib,lineBytes:64*mib,textBytes:8*mib,messages:12000});
const limitError=()=>new InputError('로컬 대화 가져오기 한도는 원본 1 GiB, 기록 한 줄 64 MiB, 공개 대화 본문 8 MiB, 메시지 12,000개입니다. 이 대화를 가져오지 않았습니다.');
const headBytes=48*1024, tailBytes=8*1024;
const dateValue=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))?Date.parse(value):0;
const projectName=raw=>typeof raw==='string'&&raw.length<=4096?(raw.includes('\\')?win32.basename(raw):basename(raw))||undefined:undefined;
const titleText=value=>typeof value==='string'?value.replace(/[\u0000-\u001f\u007f]+/g,' ').trim().slice(0,220):'';
const canonicalId=(provider,id)=>provider+':'+id.toLowerCase();

async function directory(path) {
  try {return (await lstat(path)).isDirectory();} catch (e) {if(absent(e))return false;throw e;}
}
// Only paths enumerated beneath an explicitly configured history root enter this function.
// Pin the opened regular file and check its identity again after resolving the directory chain.
async function checkedOpen(root,parts) {
  if (!await directory(root)) throw badSource();
  const base=await realpath(root);
  let at=root;
  for(const part of parts.slice(0,-1)) {
    at=join(at,part);
    if (!await directory(at)) throw badSource();
  }
  const path=join(at,parts.at(-1)),canonical=join(base,...parts);
  const before=await lstat(path);
  if (!before.isFile() || await realpath(path)!==canonical) throw badSource();
  const handle=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW||0)|(constants.O_NONBLOCK||0));
  try {
    const stat=await handle.stat();
    if (!stat.isFile() || before.ino!==stat.ino || before.dev!==stat.dev || await realpath(path)!==canonical) throw badSource();
    return {handle,stat};
  } catch(error) {await handle.close();throw error;}
}

async function entries(path) {
  try {return await directory(path)?await readdir(path,{withFileTypes:true}):[];}
  catch(error){if(absent(error))return [];throw error;}
}
async function parallelMap(values,fn) {
  const result=new Array(values.length);let next=0;
  async function consume() {
    while(next<values.length){const i=next++;result[i]=await fn(values[i]);}
  }
  await Promise.all(Array.from({length:Math.min(16,values.length)},consume));
  return result;
}

// Stream complete lines. A large tool result must never split a multibyte character or a JSON record.
async function* records(handle,bytes,maxLine,strict) {
  let chunks=[],size=0,consumed=0;
  function parse(parts,length) {
    if (!length) return;
    const text=parts.length===1?parts[0].toString('utf8'):Buffer.concat(parts,length).toString('utf8');
    if (!text.trim())return;
    try{return JSON.parse(text);}catch{if(strict)throw new InputError('로컬 대화에 읽을 수 없는 JSON 기록이 있습니다. 전체 대화를 가져오지 않았습니다.');}
  }
  if(!bytes)return;
  for await(const buffer of handle.createReadStream({start:0,end:bytes-1,autoClose:false,highWaterMark:128*1024})) {
    consumed+=buffer.length;
    let start=0;
    while(start<buffer.length) {
      const end=buffer.indexOf(10,start),piece=buffer.subarray(start,end<0?buffer.length:end);
      if(piece.length){chunks.push(piece);size+=piece.length;}
      if(size>maxLine)throw limitError();
      if(end<0)break;
      const row=parse(chunks,size);if(row)yield row;
      chunks=[];size=0;start=end+1;
    }
  }
  if(consumed!==bytes && strict)throw new InputError('대화 파일이 읽는 동안 변경됐습니다. 다시 선택해 주세요.');
  const row=parse(chunks,size);if(row)yield row;
}
async function readPart(handle,start,length) {
  if(!length)return '';
  const buf=Buffer.alloc(length);let offset=0;
  while(offset<length){const {bytesRead}=await handle.read(buf,offset,length-offset,start+offset);if(!bytesRead)break;offset+=bytesRead;}
  return buf.subarray(0,offset).toString('utf8');
}
function parseLines(text) {
  const rows=[];
  for(const line of text.split('\n')){try{rows.push(JSON.parse(line));}catch{/* A metadata window may start or end halfway through a JSON record. */}}
  return rows;
}
function codexMeta(head,rows) {
  const row=rows.find(r=>r?.type==='session_meta');
  if(row)return row.payload;
  // Large base instructions sometimes exceed the metadata window. Only consume the preceding JSON members.
  const cut=head.indexOf(',"base_instructions":');
  if(cut>0){try{const r=JSON.parse(head.slice(0,cut)+'}}');if(r.type==='session_meta')return r.payload;}catch{}}
}

function userText(value) {
  if(typeof value!=='string')return '';
  let text=value.trim();
  if (/^(?:# (?:AGENTS\.md|CLAUDE\.md) instructions for|<environment_context(?:\s|>)|<INSTRUCTIONS(?:\s|>)|<(?:task-notification|subagent_notification|teammate-message|system_instruction|local-command-caveat|command-name|local-command-stdout|bash-input|bash-stdout|bash-stderr|user-prompt-submit-hook|tool_result|permissions instructions|collaboration_mode|turn_aborted|ide_opened_file|ide_selection)(?:\s|>)|This session is being continued from a previous conversation that ran out of context|(?:\[Request interrupted by user(?: for tool use)?\]))/i.test(text))return '';
  if(/^# Files mentioned by the user:/i.test(text)) {
    const marker=/^## My request(?: for Codex)?:[ \t]*$/im.exec(text);
    if(!marker)return '';
    text=text.slice(marker.index+marker[0].length);
  }
  return text.replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi,'').replace(/<system-reminder\b[\s\S]*$/i,'').trim();
}
function unwantedClaude(row) {
  return row.isSidechain || row.isMeta || row.isCompactSummary || row.isApiErrorMessage || row.isVisibleInTranscriptOnly ||
    row.toolUseResult!==undefined || row.sourceToolAssistantUUID || row.message?.model==='<synthetic>' || row.message?.is_error;
}
function claudeUser(row) {
  if(row?.type!=='user'||unwantedClaude(row)||row.message?.role!=='user')return '';
  const content=row.message.content;
  if(typeof content==='string')return userText(content);
  if(!Array.isArray(content)||content.some(b=>b?.type==='tool_result'))return '';
  return content.filter(b=>b?.type==='text').map(b=>userText(b.text)).filter(Boolean).join('\n');
}
function codexUser(payload) {
  const parts=payload.content;
  if(!Array.isArray(parts))return userText(payload.message);
  const meta=payload.internal_chat_message_metadata_passthrough;
  return parts.map((p,i)=>{
    const kind=meta?.content_item_kinds?.[i],provenance=meta?.content_item_metadata?.[i]?.provenance?.type;
    if((kind && kind!=='user.text')||(provenance && provenance!=='user')||!['input_text','text'].includes(p?.type))return '';
    return userText(p.text);
  }).filter(Boolean).join('\n');
}
const subagent=meta=>Boolean(meta&&(meta.source?.subagent || meta.source==='subagent' || /^subagent(?:$|[_:])/i.test(meta.thread_source||'')));
function publicTurn(row,role,text) {
  if(typeof text!=='string'||!text.trim())return null;
  return {role,text,...(dateValue(row.timestamp)?{at:new Date(row.timestamp).toISOString()}:{})};
}

function transcript(provider,id) {
  const messages=[];
  let total=0,pending=null,pendingId,commentary='';
  // The same Codex input can appear three times. Raw entries carry provenance even
  // when it marks every text block as harness-authored. Never revive their echoes.
  const userVariants=new Map();
  function append(turn) {
    if(!turn)return;
    total+=Buffer.byteLength(turn.text);
    if(total>LOCAL_HISTORY_LIMITS.textBytes||messages.length>=LOCAL_HISTORY_LIMITS.messages)throw limitError();
    messages.push(turn);
  }
  function flushReply(){if(pending)append(pending);pending=null;pendingId=undefined;}
  function flushUsers(){
    const chosen=userVariants.get('raw')||userVariants.get('legacy')||userVariants.get('completed');
    if(chosen)for(const turn of chosen.items)append(turn);
    userVariants.clear();
  }
  function flush(){flushUsers();flushReply();}
  function user(row,text,source) {
    const turn=publicTurn(row,'user',text);
    flushReply();
    if(provider==='claude'){append(turn);return;}
    let variant=userVariants.get(source);
    if(!variant){variant={items:[],bytes:0};userVariants.set(source,variant);}
    if(turn){
      variant.bytes+=Buffer.byteLength(turn.text);
      if(variant.bytes>LOCAL_HISTORY_LIMITS.textBytes||variant.items.length>=LOCAL_HISTORY_LIMITS.messages)throw limitError();
      variant.items.push(turn);commentary='';
    }
  }
  function answer(row,text,messageId) {
    const turn=publicTurn(row,'assistant',text);
    if(!turn)return;
    flushUsers();
    if(provider==='claude'&&pending&&pendingId&&messageId===pendingId){
      pending.text+='\n'+turn.text;
    }else{
      if(provider==='claude'&&pendingId&&messageId&&pendingId!==messageId)flushReply();
      pending=turn;pendingId=messageId;
    }
    if(Buffer.byteLength(pending.text)>LOCAL_HISTORY_LIMITS.textBytes)throw limitError();
  }
  function codex(row) {
    const p=row?.payload;if(!p)return;
    if(row.type==='session_meta'){
      if(subagent(p)||((p.id||p.session_id) && String(p.id||p.session_id).toLowerCase()!==id))throw badSource();
      return;
    }
    const kind=p.type;
    if(row.type==='response_item'){
      if(kind==='message'&&p.role==='user'){user(row,codexUser(p),'raw');return;}
      if(kind==='message'&&p.role==='assistant'){
        const text=Array.isArray(p.content)?p.content.filter(b=>b?.type==='output_text').map(b=>b.text).join('\n'):'';
        if(p.phase && p.phase!=='final_answer'){commentary=text;return;}
        answer(row,text);return;
      }
      if(['function_call','custom_tool_call','mcp_tool_call','local_shell_call'].includes(kind))pending=null;
    } else if(row.type==='event_msg'){
      if(kind==='task_started'){flush();commentary='';}
      else if(kind==='user_message'){user(row,userText(p.message),'legacy');}
      else if(kind==='agent_message'){
        if(p.phase && p.phase!=='final_answer'){commentary=p.message;return;}
        if(p.message!==commentary)answer(row,p.message);
      } else if(kind==='item_completed'){
        const item=p.item;
        if(item?.type==='UserMessage')user(row,codexUser(item),'completed');
        if(item?.type==='AgentMessage'){
          const text=Array.isArray(item.content)?item.content.filter(b=>b?.type==='Text').map(b=>b.text).join('\n'):'';
          if(item.phase==='final_answer')answer(row,text);
          else if(item.phase)commentary=text;
        }
      } else if(kind==='task_complete'){
        if(!pending&&p.last_agent_message!==commentary)answer(row,p.last_agent_message);
        flush();commentary='';
      }
    }
  }
  function claude(row){
    if(!row||unwantedClaude(row)||(row.sessionId&&String(row.sessionId).toLowerCase()!==id))return;
    if(row.type==='user'){
      const text=claudeUser(row);
      if(text)user(row,text,'claude');
      return;
    }
    if(row.type!=='assistant'||row.message?.role!=='assistant')return;
    const {content,stop_reason:stop}=row.message;
    if(stop && !['end_turn','stop_sequence','max_tokens'].includes(stop)){pending=null;return;}
    if(Array.isArray(content)&&content.some(b=>b?.type==='tool_use'||b?.type==='server_tool_use')){pending=null;return;}
    const text=typeof content==='string'?content:Array.isArray(content)?content.filter(b=>b?.type==='text').map(b=>b.text).join('\n'):'';
    answer(row,text,row.message.id);
  }
  return {push:provider==='codex'?codex:claude,finish(){flush();return messages;}};
}

async function indexFile(root,parts,fn) {
  let file;
  try{file=await checkedOpen(root,parts);return await fn(file);}
  catch(e){if(absent(e)||e instanceof InputError||e instanceof SyntaxError)return;throw e;}
  finally{if(file)await file.handle.close();}
}
async function addStateTitles(root,titles) {
  const versions=(await entries(root)).filter(e=>e.isFile()&&/^state_\d+\.sqlite$/.test(e.name))
    .sort((a,b)=>Number(b.name.match(/\d+/)[0])-Number(a.name.match(/\d+/)[0]));
  const name=versions[0]?.name;if(!name)return;
  await indexFile(root,[name],async({stat})=>{
    const path=join(root,name);
    // SQLite opens its WAL and shared-memory files by name. Refuse external links
    // and omit live WAL databases with missing shared memory rather than creating it.
    const companions=new Set();
    for(const suffix of ['-wal','-shm','-journal']){
      try{
        const part=await lstat(path+suffix);
        if(!part.isFile() || await realpath(path+suffix)!==join(await realpath(root),name+suffix))return;
        companions.add(suffix);
      }catch(error){if(error.code!=='ENOENT')return;}
    }
    if(companions.has('-wal')&&!companions.has('-shm'))return;
    let db;
    try {
      db=new DatabaseSync(path,{readOnly:true});
      const current=await lstat(path);
      if(!current.isFile()||current.dev!==stat.dev||current.ino!==stat.ino)return;
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
      if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='threads'").get())return;
      for(const row of db.prepare('SELECT id,title FROM threads WHERE title IS NOT NULL').iterate()){
        const title=titleText(userText(row.title));
        if(typeof row.id==='string'&&title&&!titles.has(row.id.toLowerCase()))titles.set(row.id.toLowerCase(),title);
      }
    }catch(error){
      if(!error.code?.includes('SQLITE'))throw error;
    }finally{db?.close();}
  });
}
async function codexTitles(root) {
  const titles=new Map();
  await indexFile(root,['session_index.jsonl'],async({handle,stat})=>{
    for await(const r of records(handle,stat.size,2*mib,false)){
      if(typeof r?.id!=='string')continue;
      const title=titleText(r.thread_name);
      if(title)titles.set(r.id.toLowerCase(),title);
    }
  });
  await addStateTitles(root,titles);
  return titles;
}
async function claudeIndex(root,project) {
  const meta=new Map();
  await indexFile(root,['projects',project,'sessions-index.json'],async({handle,stat})=>{
    if(stat.size>16*mib)return;
    const data=JSON.parse(await readPart(handle,0,stat.size));
    for(const entry of Array.isArray(data.entries)?data.entries:[]){
      if(typeof entry?.sessionId==='string')meta.set(entry.sessionId.toLowerCase(),{
        title:titleText(userText(entry.customTitle||entry.summary||entry.firstPrompt)),project:projectName(entry.projectPath),
        hidden:entry.isSidechain===true
      });
    }
  });
  return meta;
}
async function codexCandidates(root) {
  if(!await directory(root))return [];
  const titles=await codexTitles(root);
  async function walk(parts,depth) {
    const dirs=[],files=[];
    for(const ent of await entries(join(root,...parts))) {
      if(ent.isFile()){
        const m=rolloutName.exec(ent.name);if(m){
          const id=m[1].toLowerCase();files.push({provider:'codex',id,root,parts:[...parts,ent.name],hint:{title:titles.get(id)}});
        }
      }else if(ent.isDirectory()&&depth<3&&(depth===0?/^\d{4}$/:/^\d{2}$/).test(ent.name))dirs.push([...parts,ent.name]);
    }
    for(const sub of dirs)for(const file of await walk(sub,depth+1))files.push(file);
    return files;
  }
  return (await Promise.all([walk(['sessions'],0),walk(['archived_sessions'],0)])).flat();
}
async function claudeCandidates(root) {
  if(!await directory(root))return [];
  const dirs=(await entries(join(root,'projects'))).filter(e=>e.isDirectory());
  return (await parallelMap(dirs,async dir=>{
    const parts=['projects',dir.name];
    const [rows,hints]=await Promise.all([entries(join(root,...parts)),claudeIndex(root,dir.name)]);
    const files=[];
    for(const ent of rows){
      if(!ent.isFile())continue;
      const m=sessionName.exec(ent.name);if(!m)continue;
      const id=m[1].toLowerCase(),hint=hints.get(id)||{};
      if(!hint.hidden)files.push({provider:'claude',id,root,parts:[...parts,ent.name],hint});
    }
    return files;
  })).flat();
}
const geminiFile=/^session-\d{4}-\d\d-\d\dT\d\d-\d\d-(?:\d+-)?([0-9a-f]{8})\.(jsonl?)$/i;
const geminiSourceId=new RegExp('^'+uuid+'$','i');
const badGemini=()=>new InputError('Gemini 대화 파일의 형식을 확인할 수 없습니다. 전체 대화를 가져오지 않았습니다.');
// Legacy CLI files are JSON objects; current files are append-only JSONL. Read one
// top-level field or message at a time, even in pretty-printed or minified legacy files.
function geminiObject(emit){
  let state='open',key='',parts=[],bytes=0,token=null,depth=0,quoted=false,escaped=false;
  let sawMessages=false;
  function endToken(){
    let value;try{value=JSON.parse(parts.join(''));}catch{throw badGemini();}
    parts=[];bytes=0;const kind=token;token=null;
    if(kind==='key'){key=value;state='colon';return;}
    if(kind==='message'){emit(value);state='messageSep';return;}
    if(['sessionId','startTime','lastUpdated','summary','kind'].includes(key))emit({$set:{[key]:value}});
    state='fieldSep';
  }
  function put(s){if(!s)return;bytes+=Buffer.byteLength(s);if(bytes>LOCAL_HISTORY_LIMITS.lineBytes)throw limitError();parts.push(s);}
  function feed(chunk){
    let i=0;
    while(i<chunk.length){
      if(token){
        const start=i;let ended=false;
        for(;i<chunk.length;i++){
          const c=chunk[i];
          if(quoted){
            if(escaped)escaped=false;
            else if(c==='\\')escaped=true;
            else if(c==='"'){quoted=false;if(depth===0){i++;ended=true;break;}}
          }else if(c==='"')quoted=true;
          else if(c==='{'||c==='[')depth++;
          else if((c==='}'||c===']')&&depth){depth--;if(!depth){i++;ended=true;break;}}
          else if(!depth&&/[\s,}\]]/.test(c)){ended=true;break;}
        }
        put(chunk.slice(start,i));if(ended)endToken();continue;
      }
      const c=chunk[i];if(/\s/.test(c)){i++;continue;}
      if(state==='open'&&c==='{'){state='firstKey';i++;continue;}
      if((state==='firstKey'||state==='fieldSep')&&c==='}'){state='end';i++;continue;}
      if(state==='fieldSep'&&c===','){state='nextKey';i++;continue;}
      if((state==='firstKey'||state==='nextKey')&&c==='"'){
        token='key';quoted=true;depth=0;escaped=false;put(c);i++;continue;
      }
      if(state==='colon'&&c===':'){state='value';i++;continue;}
      if(state==='value'&&key==='messages'){
        if(c!=='['||sawMessages)throw badGemini();
        sawMessages=true;state='firstMessage';i++;continue;
      }
      if((state==='firstMessage'||state==='messageSep')&&c===']'){state='fieldSep';i++;continue;}
      if(state==='messageSep'&&c===','){state='nextMessage';i++;continue;}
      if(state==='value'||((state==='firstMessage'||state==='nextMessage')&&c==='{')){
        if(!/["[{\-0-9tfn]/.test(c))throw badGemini();
        token=state==='value'?'field':'message';depth=0;quoted=false;escaped=false;continue;
      }
      throw badGemini();
    }
  }
  return {feed,finish(){if(state!=='end'||token||!sawMessages)throw badGemini();}};
}
function geminiText(content,isUser) {
  const pieces=Array.isArray(content)?content:[content];
  if(isUser&&pieces.some(p=>p?.functionResponse||p?.functionCall))return '';
  const visible=pieces.map(p=>typeof p==='string'?p:p&&!p.thought&&!p.functionCall&&!p.functionResponse&&!p.inlineData&&!p.fileData&&typeof p.text==='string'?p.text:'');
  if(!isUser)return visible.join('');
  return visible.map(s=>{
    const text=userText(s);
    return /^(?:[/?]|<(?:session_context|hook_context)\b)/i.test(text)?'':text;
  }).filter(Boolean).join('\n');
}
function geminiMeta(info,row) {
  const data=row?.$set||row;
  if(!data||data.id)return;
  if(typeof data.sessionId==='string')info.id=data.sessionId.toLowerCase();
  if(dateValue(data.startTime))info.startTime=new Date(data.startTime).toISOString();
  if(data.kind==='subagent')info.hidden=true;
  if(typeof data.summary==='string'&&titleText(data.summary))info.title=titleText(data.summary);
  if(dateValue(data.lastUpdated))info.updatedAt=new Date(data.lastUpdated).toISOString();
}
// Older CLI runs can reuse a native session UUID for unrelated transcripts.
function geminiKey(info,candidate) {
  const start=info.startTime||candidate.parts.at(-1).replace(/\.jsonl?$/i,'');
  const bytes=createHash('sha256').update(info.id+'|'+start).digest().subarray(0,16);
  bytes[6]=(bytes[6]&15)|128;bytes[8]=(bytes[8]&63)|128;
  const hex=bytes.toString('hex');
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}
function geminiHeader(head,jsonl,tail) {
  const info={};
  function see(row) {
    geminiMeta(info,row);
    if(row?.type==='user'&&!info.first)info.first=titleText(geminiText(row.displayContent??row.content,true));
    if(row?.type==='gemini'&&!row.toolCalls?.length&&!info.hasReply)info.hasReply=Boolean(geminiText(row.displayContent??row.content,false).trim());
    if(Array.isArray(row?.messages))for(const m of row.messages)see(m);
    if(Array.isArray(row?.$set?.messages))for(const m of row.$set.messages)see(m);
  }
  if(jsonl){
    for(const r of parseLines(head))see(r);
    if(!info.id){try{geminiObject(see).feed(head.split('\n',1)[0]);}catch(e){if(!(e instanceof InputError))throw e;}}
    if(tail)for(const r of parseLines(tail))if(r?.$set)geminiMeta(info,r);
  }else{
    try{geminiObject(see).feed(head);}catch(e){if(!(e instanceof InputError))throw e;}
  }
  return info;
}
async function geminiCandidates(root){
  if(!await directory(root))return [];
  const dirs=(await entries(join(root,'tmp'))).filter(e=>e.isDirectory());
  return (await parallelMap(dirs,async dir=>{
    const parts=['tmp',dir.name,'chats'],result=[];
    for(const e of await entries(join(root,...parts))){
      const m=e.isFile()&&geminiFile.exec(e.name);
      if(m)result.push({provider:'gemini',root,parts:[...parts,e.name],shortId:m[1].toLowerCase(),jsonl:m[2].toLowerCase()==='jsonl',
        hint:{project:/^[0-9a-f]{32,}$/i.test(dir.name)?undefined:titleText(dir.name)}});
    }
    return result;
  })).flat();
}
async function readGemini(file,candidate,expectedKey) {
  const {stat,handle}=file,info={},items=new Map();
  let total=0;
  function remove(id){const prior=items.get(id);if(prior)total-=prior.bytes;items.delete(id);}
  function add(row) {
    if(!row||typeof row.id!=='string')throw badGemini();
    const old=items.get(row.id);
    if(old)total-=old.bytes;
    const role=row.type==='user'?'user':row.type==='gemini'?'assistant':null;
    const visible=role&&(role==='user'||!row.toolCalls?.length);
    const useDisplay=row.displayContent!=null;
    const text=visible?geminiText(useDisplay?row.displayContent:row.content,role==='user'):'';
    const turn=publicTurn(row,role,text),bytes=turn?Buffer.byteLength(turn.text):0;
    total+=bytes;
    items.set(row.id,{role,visible,useDisplay,at:row.timestamp,turn,bytes});
    if(total>LOCAL_HISTORY_LIMITS.textBytes)throw limitError();
    if(items.size>100000)throw new InputError('Gemini 기록 항목이 100,000개를 넘어 이 대화를 가져오지 않았습니다.');
  }
  function patch(p){
    const old=items.get(p?.id);if(!old||!old.visible||old.useDisplay||p.content===undefined)return;
    const text=geminiText(p.content,old.role==='user');
    total-=old.bytes;old.turn=publicTurn({timestamp:old.at},old.role,text);
    old.bytes=old.turn?Buffer.byteLength(old.turn.text):0;total+=old.bytes;
    if(total>LOCAL_HISTORY_LIMITS.textBytes)throw limitError();
  }
  function consume(row){
    if(!row||typeof row!=='object')throw badGemini();
    if(row.$rewindTo!==undefined){
      let drop=!items.has(row.$rewindTo);
      for(const id of items.keys()){if(id===row.$rewindTo)drop=true;if(drop)remove(id);}
    }else if(row.$patch){
      const p=row.$patch;patch(p);
      for(const change of p.updates||[])patch(change);
      for(const id of p.removeIds||[])remove(id);
      for(const id of p.orderIds||[]){const entry=items.get(id);if(entry){items.delete(id);items.set(id,entry);}}
    }else if(typeof row.id==='string'){add(row);}
    else{
      geminiMeta(info,row);
      if(info.hidden||(info.id&&(!geminiSourceId.test(info.id)||!info.id.startsWith(candidate.shortId))))throw badSource();
      const data=row.$set||row;
      if(Array.isArray(data.messages)){
        if(row.$set){items.clear();total=0;}
        for(const m of data.messages)add(m);
      }
    }
  }
  if(candidate.jsonl){
    for await(const r of records(handle,stat.size,LOCAL_HISTORY_LIMITS.lineBytes,true))consume(r);
  }else{
    const parser=geminiObject(consume);
    if(stat.size)for await(const chunk of handle.createReadStream({start:0,end:stat.size-1,encoding:'utf8',autoClose:false}))parser.feed(chunk);
    parser.finish();
  }
  if(!info.id||geminiKey(info,candidate)!==expectedKey||info.hidden)throw badSource();
  const messages=Array.from(items.values(),row=>row.turn).filter(Boolean);
  if(messages.length>LOCAL_HISTORY_LIMITS.messages)throw limitError();
  return {messages,...(info.title?{title:info.title}:{}),...(info.updatedAt?{updatedAt:info.updatedAt}:{})};
}

async function describe(candidate,cache) {
  const {provider,root,parts,hint}=candidate;
  let id=candidate.id;
  let file;
  try {
    file=await checkedOpen(root,parts);
    const {handle,stat}=file;
    const key=join(root,...parts),signature=[stat.ino,stat.size,stat.mtimeMs,hint.title,hint.project].join('|');
    const known=cache.get(key);
    if(known?.signature===signature)return known.item;
    const head=await readPart(handle,0,Math.min(stat.size,headBytes));
    const rows=provider==='gemini'?[]:parseLines(head);
    let title=hint.title,project=hint.project,updatedAt=stat.mtime.toISOString();
    if(provider==='gemini'){
      const tail=candidate.jsonl&&stat.size>headBytes?await readPart(handle,Math.max(headBytes,stat.size-tailBytes),Math.min(tailBytes,stat.size-headBytes)):'';
      const data=geminiHeader(head,candidate.jsonl,tail);
      if(data.hidden||!geminiSourceId.test(data.id||'')||!data.id.startsWith(candidate.shortId))return;
      if(stat.size<=headBytes&&!data.first&&!data.hasReply)return;
      id=geminiKey(data,candidate);title=data.title||data.first;updatedAt=data.updatedAt||updatedAt;
    }else if(provider==='codex'){
      const meta=codexMeta(head,rows);
      if(subagent(meta)||((meta?.id||meta?.session_id)&&String(meta.id||meta.session_id).toLowerCase()!==id))return;
      project=projectName(meta?.cwd);
      for(const row of rows){
        if(title)break;
        if(row?.type==='response_item'&&row.payload?.role==='user')title=titleText(codexUser(row.payload));
        else if(row?.type==='event_msg'&&row.payload?.type==='user_message')title=titleText(userText(row.payload.message));
      }
    }else{
      if(stat.size>headBytes)rows.push(...parseLines(await readPart(handle,Math.max(headBytes,stat.size-tailBytes),Math.min(tailBytes,stat.size-headBytes))));
      const conversational=rows.filter(r=>r?.type==='user'||r?.type==='assistant');
      if(conversational.length && conversational.every(r=>r.isSidechain))return;
      let firstUser;
      for(const row of rows){
        if(!row||row.isSidechain||(row.sessionId&&String(row.sessionId).toLowerCase()!==id))continue;
        if(row.type==='custom-title'&&titleText(row.customTitle))title=titleText(row.customTitle);
        project ||= projectName(row.cwd);
        firstUser ||= titleText(claudeUser(row));
      }
      title ||= firstUser;
    }
    title||=({codex:'Codex',claude:'Claude Code',gemini:'Gemini CLI'})[provider]+' 대화 · '+updatedAt.slice(0,10);
    const item={id:canonicalId(provider,id),provider,title,updatedAt,...(project?{project}:{})};
    cache.set(key,{signature,item});
    return item;
  } catch(e){if(absent(e)||e instanceof InputError)return;throw e;}
  finally{if(file)await file.handle.close();}
}
export function createLocalHistorySources({
  codexHome=process.env.CODEX_HOME||join(homedir(),'.codex'),
  claudeHome=process.env.CLAUDE_CONFIG_DIR||join(homedir(),'.claude'),
  geminiHome=join(process.env.GEMINI_CLI_HOME||homedir(),process.env.SANDBOX==='sandbox-exec'?'.cache':'','.gemini')
}={}) {
  const roots={codex:resolve(codexHome),claude:resolve(claudeHome),gemini:resolve(geminiHome)};
  const readers={codex:codexCandidates,claude:claudeCandidates,gemini:geminiCandidates};
  const catalog=new Map(),inFlight=new Map();
  const metadata={codex:new Map(),claude:new Map(),gemini:new Map()};
  async function scan(provider) {
    const candidates=await readers[provider](roots[provider]);
    const cache=metadata[provider];
    const currentPaths=new Set(candidates.map(candidate=>join(candidate.root,...candidate.parts)));
    for(const key of cache.keys())if(!currentPaths.has(key))cache.delete(key);
    const descriptions=await parallelMap(candidates,candidate=>describe(candidate,cache));
    const sessions=new Map();
    for(let i=0;i<candidates.length;i++){
      const item=descriptions[i];if(!item)continue;
      if(!sessions.has(item.id)||sessions.get(item.id).item.updatedAt<item.updatedAt)sessions.set(item.id,{item,candidate:candidates[i]});
    }
    catalog.set(provider,{sessions,time:Date.now()});
    return sessions;
  }
  async function inventory(provider,refresh=false) {
    const existing=catalog.get(provider);
    if(!refresh&&existing&&Date.now()-existing.time<15000)return existing.sessions;
    let request=inFlight.get(provider);
    if(!request){
      request=scan(provider).finally(()=>inFlight.delete(provider));inFlight.set(provider,request);
    }
    return request;
  }
  async function list({provider,query='',offset=0,limit=40}={}) {
    if(provider && ![...Object.keys(readers),'all'].includes(provider))throw new InputError('대화 기록의 제공자를 확인해 주세요.');
    if(typeof query!=='string'||query.length>400||!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>100)throw new InputError('대화 목록의 검색어나 페이지 범위를 확인해 주세요.');
    const providers=provider&&provider!=='all'?[provider]:Object.keys(readers);
    const sources=await Promise.all(providers.map(p=>inventory(p)));
    const search=query.trim().normalize('NFC').toLocaleLowerCase();
    const items=sources.flatMap(rows=>Array.from(rows.values(),row=>row.item))
      .filter(row=>!search||(row.title+' '+(row.project||'')).normalize('NFC').toLocaleLowerCase().includes(search))
      .sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)||a.id.localeCompare(b.id));
    return {items:items.slice(offset,offset+limit),total:items.length,hasMore:offset+limit<items.length};
  }
  async function read(id) {
    const match=typeof id==='string'&&sourceId.exec(id);
    if(!match||id!==id.toLowerCase())throw badSource();
    const provider=match[1],native=match[2];
    let file,row;
    for(const refresh of [false,true]){
      row=(await inventory(provider,refresh)).get(id);
      if(!row)continue;
      try{file=await checkedOpen(row.candidate.root,row.candidate.parts);break;}
      catch(error){if(!absent(error)&&!(error instanceof InputError))throw error;}
    }
    if(!file)throw badSource();
    try{
      const {stat,handle}=file;
      if(stat.size>LOCAL_HISTORY_LIMITS.fileBytes)throw limitError();
      let result;
      if(provider==='gemini')result=await readGemini(file,row.candidate,native);
      else{
        const chat=transcript(provider,native);
        for await(const record of records(handle,stat.size,LOCAL_HISTORY_LIMITS.lineBytes,true))chat.push(record);
        result={messages:chat.finish()};
      }
      const after=await handle.stat();
      if(after.size!==stat.size||after.mtimeMs!==stat.mtimeMs)throw new InputError('대화가 갱신 중입니다. 잠시 후 다시 선택해 주세요.');
      return {...row.item,updatedAt:stat.mtime.toISOString(),...result};
    }finally{await file.handle.close();}
  }
  return {list,read};
}
