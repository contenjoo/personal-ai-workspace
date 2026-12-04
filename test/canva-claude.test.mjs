import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough,Writable} from 'node:stream';
import test from 'node:test';
import {createClaudeCanvaBridge} from '../canva-claude.mjs';

const capabilities=['mcp_call_result_not_for_model_v1','mcp_call_check_permissions_v1'];
const item={id:'DAAbcdefg',title:'자료',urls:{view_url:'https://www.canva.com/design/DAAbcdefg/view'},page_count:3};
const server={name:'claude.ai Canva',status:'connected',source:'claudeai',config:{type:'claudeai-proxy'},tools:[
  {name:'search-designs',annotations:{readOnly:true}},{name:'read-design',annotations:{readOnly:true}},
  {name:'edit-design',annotations:{readOnly:true}},{name:'get-design',annotations:{readOnly:false}},
]};
function mockCli({servers=[server],caps=capabilities}={}) {
  const sent=[],spawns=[];
  function spawn(command,args,opts) {
    spawns.push({command,args,opts});
    const child=new EventEmitter();
    child.stdout=new PassThrough();
    child.stdin=new Writable({write(chunk,encoding,done) {
      const {request_id,request}=JSON.parse(chunk);
      sent.push(request);
      let response;
      if(request.subtype==='initialize') response={capabilities:caps};
      if(request.subtype==='mcp_status') response={mcpServers:servers};
      if(request.subtype==='mcp_call') response=request.tool.endsWith('search-designs')
        ? {structuredContent:{items:[item]}}
        : {content:[{type:'text',text:JSON.stringify({design_metadata:item})}]};
      const event={type:'control_response',response:{request_id,subtype:'success',response}};
      queueMicrotask(()=>child.stdout.write(JSON.stringify(event)+'\n'));
      done();
    }});
    child.kill=()=>{queueMicrotask(()=>child.emit('close',0));return true;};
    return child;
  }
  return {api:createClaudeCanvaBridge({spawn}),sent,spawns};
}

test('모델 요청 없이 Claude의 정식 Canva 서버에서 조회 도구만 사용한다',async()=>{
  const {api,sent,spawns}=mockCli();
  assert.deepEqual(await api.listTools(),['search-designs','read-design']);
  assert.deepEqual((await api.search('기획서',{limit:1,ownership:'owned'})).items[0],
    {id:item.id,title:item.title,url:item.urls.view_url,pageCount:3});
  assert.equal((await api.getDesign(item.id)).pageCount,3);
  const calls=sent.filter(r=>r.subtype==='mcp_call');
  assert.deepEqual(calls.map(r=>r.tool),['mcp__claude_ai_Canva__search-designs','mcp__claude_ai_Canva__read-design']);
  assert.ok(calls.every(r=>r.result_not_for_model && r.check_permissions && r.arguments.user_intent));
  assert.deepEqual(calls[1].arguments.filter,{fields:['design_metadata']});
  assert.ok(sent.every(r=>['initialize','mcp_status','mcp_call'].includes(r.subtype)));
  assert.ok(spawns.every(({command,args,opts})=>command==='claude' && args.includes('--no-session-persistence') &&
    args[args.indexOf('--tools')+1]==='' && !('ANTHROPIC_API_KEY' in opts.env)));
});

test('설정·플러그인 유사 이름 또는 제어 권한을 제공하지 않는 CLI에서는 도구를 호출하지 않는다',async()=>{
  const forged={...server,source:'local',config:{type:'http'}};
  for(const options of [{servers:[forged]},{servers:[server,{...forged,name:'claude_ai_Canva'}]},{caps:[]},
    {servers:[{...server,status:'needs-auth'}]}]) {
    const {api,sent}=mockCli(options);
    assert.equal(await api.available(),false);
    assert.ok(!sent.some(r=>r.subtype==='mcp_call'));
  }
});

test('동시 상태 요청은 하나의 Claude 실행을 공유하고 다음 확인에서는 상태를 다시 읽는다',async()=>{
  const {api,spawns}=mockCli();
  assert.deepEqual(await Promise.all([api.available(),api.available()]),[true,true]);
  assert.equal(spawns.length,1);
  await api.available();
  assert.equal(spawns.length,2);
});
