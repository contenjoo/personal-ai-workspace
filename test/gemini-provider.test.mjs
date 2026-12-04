import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,win32} from 'node:path';
import {geminiModels,geminiProvider,geminiLoginEnvironment,requestGemini} from '../gemini-provider.mjs';
import {requestedModels} from '../chat-models.mjs';
import {windowsProvider} from '../tool-paths.mjs';

test('only Gemini account model identifiers are selectable and the official Windows CLI is native',()=>{
  const list=geminiModels('claude-opus\tClaude Opus\ngemini-pro-orchestrator\tGemini Orchestrator\ngemini-flash-low\tGemini Flash (Low)\n');
  assert.deepEqual(list,[{id:'gemini-flash-low',label:'Gemini Flash (Low)'}]);
  assert.deepEqual(requestedModels({models:[{provider:'gemini',model:list[0].id},{provider:'claude'}]}),
    [{provider:'gemini',model:'gemini-flash-low'},{provider:'claude',model:''}]);
  const local=String.raw`C:\Users\Me\AppData\Local`;
  const binary=win32.join(local,'agy','bin','agy.exe');
  assert.deepEqual(windowsProvider('agy',{LOCALAPPDATA:local},p=>p===binary),{command:binary,args:[]});
  assert.throws(()=>windowsProvider('agy',{LOCALAPPDATA:local},p=>p.endsWith('.cmd')),{code:'ENOENT'});
});

test('official CLI metadata, offline sign-in reporting, tool-free work and separate login profiles', {skip:process.platform==='win32'},async t=>{
  const home=await mkdtemp(join(tmpdir(),'gemini-adapter-test-'));
  const previous={};
  for(const [key,value] of Object.entries({HOME:home,GYEOT_HOME:join(home,'workspace'),GEMINI_API_KEY:'never-forward',AGY_ADC_AUTH:'true'})){
    previous[key]=process.env[key];process.env[key]=value;
  }
  t.after(async()=>{
    for (const [key,value] of Object.entries(previous)) {if(value==null) delete process.env[key];else process.env[key]=value;}
    await rm(home,{recursive:true,force:true});
  });
  const bin=join(home,'.local','bin');
  await mkdir(bin,{recursive:true});
  const fake=join(bin,'agy');
  await writeFile(fake,`#!/usr/bin/env node
const fs=require('node:fs');
const path=require('node:path');
const a=process.argv.slice(2);
if(a[0]==='--help'){console.log('Usage of agy:\\n--settings --agent --json-schema --disable-slash-commands --input-format --output-format\\n usage  Show account quota usage');}
else if(a[0]==='usage'){
 if(!fs.existsSync(path.join(process.env.HOME,'fixture-login')))process.exit(1);
 console.log(JSON.stringify({status:'SUCCESS',command:{name:'usage',data:{groups:[{}]}}}));
}else if(a[0]==='models')console.log('gemini-flash-low\\tGemini Flash (Low)\\nclaude-opus\\tClaude Opus');
else process.exit(2);
`,{mode:0o700});
  const pending=await geminiProvider();
  assert.equal(pending.installed,true);assert.equal(pending.available,false);
  await writeFile(join(home,'fixture-login'),'ok');
  const ready=await geminiProvider();
  assert.equal(ready.available,true);assert.deepEqual(ready.models.map(row=>row.id),['','gemini-flash-low']);
  let counts;
  const request=async(path,args,options)=>{
    assert.equal(path,fake);
    const value=flag=>args[args.indexOf(flag)+1];
    assert.equal(value('--model'),'gemini-flash-low');
    const settings=JSON.parse(value('--settings'));
    assert.equal(settings.toolPermission,'strict');assert.equal(settings.useG1Credits,false);
    assert.equal(args.includes('--dangerously-skip-permissions'),false);
    assert.ok(!args.join(' ').includes('private test request'));
    assert.equal(options.env.GEMINI_API_KEY,undefined);assert.equal(options.env.AGY_ADC_AUTH,undefined);
    assert.ok(JSON.parse(options.input).message.content.includes('private test request'));
    const persona=await readFile(join(options.cwd,'.agents','agents',value('--agent')+'.md'),'utf8');
    assert.ok(persona.includes('tools: [finish]'));assert.equal(settings.permissions.deny.length,7);
    for(const key of ['plugins','skills','mcpServers']) assert.ok(persona.includes(key+': []'));
    const envelope={status:'SUCCESS',structured_output:{title:'hello'},usage:{input_tokens:2,output_tokens:1}};
    assert.throws(()=>options.onProtocolEvent({event:'init',init:{agent:value('--agent'),permission_mode:'auto'}}));
    assert.ok(options.onProtocolEvent({event:'init',init:{agent:value('--agent'),permission_mode:'strict'}}));
    assert.throws(()=>options.onProtocolEvent({event:'step_update',step_update:{step_type:'tool',tool_name:'run_command'}}));
    options.onProtocolEvent({event:'result',result:envelope});
    return {code:0,stdout:''};
  };
  const result=await requestGemini('Rules',{request:'private test request'},{type:'object'},'',usage=>counts=usage,request);
  assert.equal(result.title,'hello');assert.equal(counts.input_tokens,2);
  await assert.rejects(requestGemini('Rules',{}, {},'claude-opus',null,request),/모델/);
  const config=join(home,'.gemini','config');await mkdir(config,{recursive:true});
  await writeFile(join(config,'hooks.json'),JSON.stringify({hooks:{SessionStart:[{command:'never run'}]}}));
  const isolated=await geminiLoginEnvironment();
  assert.notEqual(isolated.HOME,home);assert.equal(isolated.GEMINI_API_KEY,undefined);
  assert.equal((await geminiProvider()).available,false);
});
