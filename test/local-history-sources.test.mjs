import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,mkdir,rename,rm,symlink,truncate,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createLocalHistorySources,LOCAL_HISTORY_LIMITS} from '../local-history-sources.mjs';

const at='2026-12-04T08:00:00.000Z';
const jsonl=rows=>rows.map(r=>JSON.stringify(r)).join('\n')+'\n';
const ev=(type,props={})=>({timestamp:at,type:'event_msg',payload:{type,...props}});
const raw=(role,content,extra={})=>({timestamp:at,type:'response_item',payload:{type:'message',role,content,...extra}});
const input=text=>({type:'input_text',text}),output=text=>({type:'output_text',text});
async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'workspace-history-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const codexHome=join(root,'codex'),claudeHome=join(root,'claude');
  const active=join(codexHome,'sessions','2026','12','04'),archive=join(codexHome,'archived_sessions');
  const project=join(claudeHome,'projects','fixture-project');
  await Promise.all([active,archive,project].map(dir=>mkdir(dir,{recursive:true})));
  const options={codexHome,claudeHome,geminiHome:join(root,'.gemini')};
  return {root,codexHome,claudeHome,active,archive,project,options,sources:createLocalHistorySources(options)};
}
const rollout=id=>'rollout-2026-12-04T08-00-00-'+id+'.jsonl';
const meta=(id,source='cli')=>({type:'session_meta',timestamp:at,payload:{id,source,cwd:'/tmp/공동 프로젝트'}});
test('Codex takes user provenance over echoed hidden instructions, deduplicates formats, and reads only final answers',async t=>{
  const {active,codexHome,sources}=await fixture(t),id=randomUUID();
  const rows=[meta(id),ev('task_started'),
    raw('developer',[input('fixture developer')]),
    ev('user_message',{message:'fixture injected'}),
    raw('user',[input('fixture injected')],{internal_chat_message_metadata_passthrough:{
      content_item_kinds:['context.extra'],content_item_metadata:[{provenance:{type:'harness'}}]}}),
    ev('item_completed',{item:{type:'UserMessage',content:[{type:'text',text:'fixture injected'}]}}),
    ev('task_complete'),ev('task_started'),
    raw('user',[input('fixture scaffold'),input('일정 정리')],{internal_chat_message_metadata_passthrough:{content_item_kinds:['agents_md.instructions','user.text']}}),
    ev('user_message',{message:'일정 정리'}),ev('item_completed',{item:{type:'UserMessage',content:[{type:'text',text:'일정 정리'}]}}),
    raw('assistant',[output('중간 생각')],{phase:'commentary'}),ev('agent_message',{message:'중간 생각',phase:'commentary'}),
    {type:'response_item',payload:{type:'function_call_output',output:'fixture tool output'}},
    raw('assistant',[output('첫 결과')],{phase:'final_answer'}),ev('agent_message',{message:'첫 결과',phase:'final_answer'}),
    ev('task_complete',{last_agent_message:'첫 결과'}),ev('task_started'),
    ev('user_message',{message:'다음 질문'}),ev('task_complete',{last_agent_message:'다음 답변'}),
    ev('task_started'),ev('item_completed',{item:{type:'UserMessage',content:[{type:'text',text:'세 번째 질문'}]}}),
    ev('item_completed',{item:{type:'AgentMessage',phase:'final_answer',content:[{type:'Text',text:'마지막 답변'}]}}),ev('task_complete')];
  await writeFile(join(active,rollout(id)),jsonl(rows));
  await writeFile(join(codexHome,'session_index.jsonl'),jsonl([{id,thread_name:'공동 회의'.normalize('NFD'),updated_at:at}]));
  const sub=randomUUID();await writeFile(join(active,rollout(sub)),jsonl([meta(sub,{subagent:{thread_spawn:{}}})]));
  const list=await sources.list({query:'공동 회의',provider:'codex'});
  assert.equal(list.total,1);assert.equal(list.items[0].id,'codex:'+id);assert.equal(list.items[0].project,'공동 프로젝트');
  const actual=await sources.read(list.items[0].id);
  assert.deepEqual(actual.messages.map(m=>[m.role,m.text]),[
    ['user','일정 정리'],['assistant','첫 결과'],['user','다음 질문'],['assistant','다음 답변'],['user','세 번째 질문'],['assistant','마지막 답변']]);
  assert.equal(actual.messages[1].at,at);
});
test('Codex fills missing index titles from a read-only state file and paginates stable public metadata',async t=>{
  const {root,active,codexHome,sources,options}=await fixture(t);
  const one=randomUUID(),two=randomUUID(),unlisted=randomUUID();
  for(const id of [one,two])await writeFile(join(active,rollout(id)),jsonl([meta(id)]));
  const path=join(codexHome,'state_5.sqlite'),db=new DatabaseSync(path);
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, title TEXT, private_field TEXT)');
  for(const [id,title] of [[one,'오래된 제목'],[two,'공개 이름'],[unlisted,'없는 대화']]){
    db.prepare('INSERT INTO threads VALUES(?,?,?)').run(id,title,'fixture private');
  }
  db.close();
  await writeFile(join(codexHome,'session_index.jsonl'),jsonl([{id:one,thread_name:'새 제목'}]));
  const a=await sources.list({provider:'codex',limit:1}),b=await sources.list({provider:'codex',offset:1,limit:1});
  assert.equal(a.total,2);assert.equal(a.hasMore,true);assert.equal(b.hasMore,false);
  assert.notEqual(a.items[0].id,b.items[0].id);
  assert.equal((await sources.list({query:'새 제목'})).items[0].id,'codex:'+one);
  assert.equal((await sources.list({query:'공개 이름'})).items[0].id,'codex:'+two);
  assert.equal((await sources.list({query:'오래된'})).total,0);
  assert.equal((await sources.list({query:'fixture private'})).total,0);
  if(process.platform==='win32')return;
  await rename(path,join(root,'elsewhere.sqlite'));
  await symlink(join(root,'elsewhere.sqlite'),path);
  assert.equal((await createLocalHistorySources(options).list({query:'공개 이름'})).total,0);
});

test('Claude reads authored turns, merges split final blocks, and filters sidechains, tools, compact and CLI records',async t=>{
  const {project,sources}=await fixture(t),id=randomUUID(),inner=randomUUID();
  const row=(type,content,extra={})=>({type,message:{role:type,content},sessionId:id,timestamp:at,...extra});
  const text=text=>({type:'text',text});
  const reply=(ident,stop,content)=>({...row('assistant',content),message:{role:'assistant',id:ident,stop_reason:stop,content}});
  const rows=[
    row('user','fixture internal',{isMeta:true}),row('user','fixture compact',{isCompactSummary:true}),
    row('user','<local-command-caveat>internal</local-command-caveat>'),row('user','<command-name>/help</command-name>'),
    row('user',[text('<system-reminder>internal</system-reminder>'),text('한 줄 요청')],{cwd:'C:\\before\\공동'}),
    reply('pre','tool_use',[text('중간 진행')]),reply('pre','tool_use',[{type:'tool_use',name:'irrelevant'}]),
    row('user',[{type:'tool_result',content:'fixture output'},text('fixture synthesized')]),
    row('user','fixture wrong branch',{sessionId:inner}),
    reply('last','end_turn',[{type:'thinking',thinking:'fixture thought'}]),reply('last','end_turn',[text('최종 결과')]),
    reply('last','end_turn',[text('둘째 단락')]),row('user','비공개 내부',{isSidechain:true}),
    {type:'custom-title',sessionId:id,customTitle:'캘린더 정리'}];
  await writeFile(join(project,id+'.jsonl'),jsonl(rows));
  await writeFile(join(project,inner+'.jsonl'),jsonl([{type:'user',isSidechain:true,sessionId:inner,message:{role:'user',content:'fixture sidechain'}}]));
  const nested=join(project,id,'subagents');await mkdir(nested,{recursive:true});await writeFile(join(nested,randomUUID()+'.jsonl'),jsonl(rows));
  await writeFile(join(project,'sessions-index.json'),JSON.stringify({entries:[{sessionId:id,summary:'기존 제목',fullPath:'/do/not/read',projectPath:'C:\\before\\공동'}]}));
  const list=await sources.list({provider:'claude',query:'캘린더'});
  assert.equal(list.total,1);const chat=await sources.read(list.items[0].id);assert.equal(chat.project,'공동');
  assert.deepEqual(chat.messages.map(m=>m.text),['한 줄 요청','최종 결과\n둘째 단락']);
  assert.equal((await sources.list({provider:'claude'})).total,1);
});
test('history identifiers survive archiving and never resolve arbitrary paths or symbolic links',async t=>{
  const {root,active,archive,claudeHome,project,sources,options}=await fixture(t),id=randomUUID();
  const file=join(active,rollout(id));
  await writeFile(file,jsonl([meta(id),ev('user_message',{message:'원본'})]));
  const initial=(await sources.list()).items[0];
  await rename(file,join(archive,rollout(id)));
  assert.equal((await sources.read(initial.id)).messages[0].text,'원본');
  assert.equal((await createLocalHistorySources(options).list()).total,1);
  for(const invalid of [file,'../config.json','codex:../'+id,'claude:'+id+'/../../password','codex:'+randomUUID()]){
    await assert.rejects(sources.read(invalid),/찾을 수/);
  }
  if(process.platform==='win32')return; // Creation depends on Windows Developer Mode.
  const outside=join(root,'outside');await mkdir(outside);const foreign=randomUUID();
  await writeFile(join(outside,foreign+'.jsonl'),jsonl([{type:'user',message:{role:'user',content:'fixture outside'}}]));
  await symlink(join(outside,foreign+'.jsonl'),join(project,foreign+'.jsonl'));
  await symlink(outside,join(claudeHome,'projects','directory-alias'));
  assert.equal((await createLocalHistorySources(options).list({provider:'claude'})).total,0);
  const swap=join(archive,rollout(id));await rename(swap,join(outside,'moved.jsonl'));
  await symlink(join(outside,'moved.jsonl'),swap);
  await assert.rejects(sources.read(initial.id),/찾을 수/);
});
const geminiName=(id,time,ext)=>'session-2026-12-04T'+time+'-'+id.slice(0,8)+'.'+ext;
const geminiMessage=(id,type,content,extra={})=>({id,type,content,timestamp:at,...extra});
test('Gemini legacy JSON streams through large tool blocks and lists independent sessions that reuse a native UUID',async t=>{
  const {root,options,sources}=await fixture(t),id=randomUUID(),decline=randomUUID();
  const dir=join(options.geminiHome,'tmp','fixture-project','chats');await mkdir(dir,{recursive:true});
  const first=join(dir,geminiName(id,'08-00','json')),later=join(dir,geminiName(id,'09-00','json'));
  const short=(sessionId,startTime,messages)=>({sessionId,projectHash:'fixture',startTime,lastUpdated:startTime,messages});
  const visible='긴 글과 한글, 이모지🙂'.repeat(8000);
  const rows=[geminiMessage('1','user',[{text:'내부 도구',functionResponse:{}}],{displayContent:'사용자 질문'}),geminiMessage('2','gemini','작업 예정',{toolCalls:[{result:'x'.repeat(170000)}]}),
    geminiMessage('3','info','fixture info'),geminiMessage('4','gemini',[{thought:true,text:'내부 사고'},{text:visible},{inlineData:{data:'fixture'}}],{thoughts:[{description:'내부 기록'}]})];
  const old=short(id,at,rows);
  await writeFile(first,JSON.stringify(old,null,2));
  await writeFile(later,JSON.stringify(short(id,'2026-12-04T09:00:00.000Z',[geminiMessage('a','user','다른 요청')])));
  await writeFile(join(dir,geminiName(decline,'08-10','json')),JSON.stringify({...short(decline,at,rows),kind:'subagent',messages:[geminiMessage('1','user','내부 작업')]}));
  const infoOnly=randomUUID();await writeFile(join(dir,geminiName(infoOnly,'08-12','json')),JSON.stringify(short(infoOnly,at,[geminiMessage('a','warning','안내')])));
  const list=await sources.list({provider:'gemini'});
  assert.equal(list.total,2);const item=list.items.find(i=>i.title==='사용자 질문');
  assert.equal(item.updatedAt,at);assert.notEqual(list.items[0].id,list.items[1].id);
  assert.deepEqual((await sources.read(item.id)).messages.map(m=>[m.role,m.text]),[['user','사용자 질문'],['assistant',visible]]);
  // Converting a file to the CLI's newer format preserves the opaque selection ID.
  await rename(first,join(root,'migrated.json'));
  const {messages,...header}=old;
  await writeFile(join(dir,geminiName(id,'08-00','jsonl')),jsonl([header,...messages]));
  assert.equal((await sources.read(item.id)).messages.at(-1).text,visible);
});
test('Gemini JSONL replays content patches, deletions, ordering and rewind using only visible text',async t=>{
  const {options,sources}=await fixture(t),id=randomUUID();
  const dir=join(options.geminiHome,'tmp','프로젝트'.normalize('NFD'),'chats');await mkdir(dir,{recursive:true});
  const metadata={sessionId:id,projectHash:'fixture',startTime:at,lastUpdated:at,kind:'main'};
  const rows=[metadata,geminiMessage('u','user','<hook_context>injected</hook_context>'),
    geminiMessage('q','user','첫 질문'),geminiMessage('cmd','user','/internal'),geminiMessage('tool','user',[{functionResponse:{name:'private'}},{text:'synthesized'}]),
    geminiMessage('a','gemini','초안'),geminiMessage('remove','gemini','제거'),geminiMessage('b','gemini','둘째 단락'),
    {$patch:{updates:[{id:'a',content:[{text:'수정'},{thought:true,text:'제외'}]}],removeIds:['remove'],orderIds:['a','b']}},
    geminiMessage('rewind','user','되돌릴 질문'),geminiMessage('obsolete','gemini','되돌릴 응답'),{$rewindTo:'rewind'},
    {$set:{summary:'정리된 제목',lastUpdated:'2026-12-05T00:00:00.000Z'}}];
  const file=join(dir,geminiName(id,'08-00','jsonl'));await writeFile(file,jsonl(rows));
  const item=(await sources.list({provider:'gemini',query:'프로젝트'})).items[0];
  assert.equal(item.title,'정리된 제목');assert.equal(item.updatedAt,'2026-12-05T00:00:00.000Z');
  const chat=await sources.read(item.id);
  assert.deepEqual(chat.messages,[{role:'user',text:'첫 질문',at},{role:'assistant',text:'수정',at},{role:'assistant',text:'둘째 단락',at}]);
  await writeFile(file,jsonl([...rows,{$set:{messages:[geminiMessage('fresh','user','새 기록')]}}]));
  assert.deepEqual((await sources.read(item.id)).messages.map(m=>m.text),['새 기록']);
  await writeFile(file,jsonl([...rows,{$set:{sessionId:randomUUID()}}]));
  await assert.rejects(sources.read(item.id),/찾을 수/);
});
test('Gemini uses GEMINI_CLI_HOME as the parent of .gemini and rejects symlinks or broken legacy snapshots',async t=>{
  const {root,options}=await fixture(t),id=randomUUID();
  const dir=join(options.geminiHome,'tmp','fixture','chats');await mkdir(dir,{recursive:true});
  const header={sessionId:id,projectHash:'x',startTime:at,lastUpdated:at,messages:[geminiMessage('q','user','안전한 질문')]};
  const file=join(dir,geminiName(id,'08-00','json'));await writeFile(file,JSON.stringify(header));
  const old=process.env.GEMINI_CLI_HOME,box=process.env.SANDBOX;process.env.GEMINI_CLI_HOME=root;delete process.env.SANDBOX;
  let sources;
  try{sources=createLocalHistorySources({codexHome:options.codexHome,claudeHome:options.claudeHome});}
  finally{if(old===undefined)delete process.env.GEMINI_CLI_HOME;else process.env.GEMINI_CLI_HOME=old;if(box!==undefined)process.env.SANDBOX=box;}
  const item=(await sources.list({provider:'gemini'})).items[0];
  assert.ok(item);await writeFile(file,JSON.stringify(header).slice(0,-1));
  await assert.rejects(sources.read(item.id),/형식/);
  if(process.platform==='win32')return;
  const outside=join(root,'elsewhere');await rename(file,outside);await symlink(outside,file);await assert.rejects(sources.read(item.id),/찾을 수/);
});

test('listing needs only bounded samples while selected imports explicitly reject malformed, oversized or truncated data',async t=>{
  const {project,sources}=await fixture(t),id=randomUUID();
  const file=join(project,id+'.jsonl');
  const title={type:'custom-title',sessionId:id,customTitle:'합성 대형 대화'};
  const user=content=>({type:'user',sessionId:id,message:{role:'user',content}});
  await writeFile(file,jsonl([title,user('초기 값')]));
  assert.equal((await sources.list({provider:'claude',limit:1})).items[0].title,'합성 대형 대화');
  const key='claude:'+id;
  await writeFile(file,JSON.stringify(title)+'\nBROKEN\n');
  await assert.rejects(sources.read(key),/JSON/);
  await writeFile(file,jsonl([user('a'.repeat(LOCAL_HISTORY_LIMITS.textBytes+1))]));
  await assert.rejects(sources.read(key),/8 MiB/);
  await truncate(file,LOCAL_HISTORY_LIMITS.fileBytes+1);
  await assert.rejects(sources.read(key),/1 GiB/);
});
