import assert from 'node:assert/strict';
import test from 'node:test';
import {createMacControl} from '../mac-control.mjs';
import {macMcpConfig} from '../mac-mcp.mjs';

const selected={window:9,pid:777,bundle:'local.test',launch:'i1',app:'검증 앱',title:'검증 창'};
const play={role:'AXButton',label:'재생',actions:['press'],path:[1],identity:'play'};
const blocked={role:'AXButton',label:'발송',actions:[],path:[2],identity:'send'};
function connector(custom) {
  const calls=[];
  async function run(command,input) {
    calls.push({command,input});
    if(custom) {
      const override=await custom(command,input);
      if(override!==undefined) return override;
    }
    if(command==='status') return {screenRecording:true,accessibility:true};
    if(command==='windows') return {windows:[selected]};
    if(command==='validate') {assert.equal(input.target.window,9);return {...selected};}
    if(command==='observe') return {title:selected.title,elements:[play,blocked]};
    if(command==='act') return {ok:true,marker:{x:100,y:50,width:400,height:200}};
    if(command==='frame') return {jpeg:Buffer.from([255,216,255,217]).toString('base64'),width:400,height:200};
    return {ok:true};
  }
  return {calls,mac:createMacControl({native:{supported:true,helperPath:'/local/test',run}})};
}
async function select(mac) {
  const {windows}=await mac.windows();
  assert.equal(windows.length,1);assert.deepEqual(Object.keys(windows[0]).sort(),['app','id','title']);
  return (await mac.connect(windows[0].id)).session.id;
}
test('선택한 창 안에서만 관찰하고 현재 기록의 동작 참조를 한 번 사용한다',async()=>{
  const {mac,calls}=connector();
  await assert.rejects(async()=>mac.observe('invalid'),/선택/);
  await assert.rejects(mac.connect('9'),/목록/);
  const id=await select(mac);
  const first=await mac.observe(id);
  const second=await mac.observe(id);
  assert.equal(second.revision,2);
  assert.equal(second.elements[1].ref,undefined);
  assert.equal(second.elements[0].path,undefined);
  await assert.rejects(mac.act(id,{kind:'press',ref:first.elements[0].ref}),/대상/);
  await assert.rejects(mac.act(id,{kind:'search',ref:second.elements[0].ref,text:'bad'}),/대상/);
  await mac.act(id,{kind:'press',ref:second.elements[0].ref});
  const state=(await mac.status()).session;
  assert.deepEqual(state.lastAction,{x:100,y:50});assert.equal(state.width,400);
  const human=(await mac.take(id)).session;
  assert.equal(human.lastAction,undefined);assert(human.revision>state.revision);
  assert((await mac.release(id)).session.revision>human.revision);
  assert.equal(calls.filter(c=>c.command==='act').length,1);
  assert.equal(calls.find(c=>c.command==='act').input.element.identity,'play');
  await assert.rejects(mac.act(id,{kind:'press',ref:second.elements[0].ref}),/대상/);
  await mac.stop(id);await assert.rejects(mac.frame(id),/선택/);
});
test('사용자가 조작권을 가져갈 때 진행 중인 모델 관찰을 폐기하고 기존 참조를 무효화한다',async()=>{
  const hold=Promise.withResolvers(), enter=Promise.withResolvers();
  const {mac}=connector(async command=>{
    if(command==='observe') {enter.resolve();await hold.promise;return {title:'검증 창',elements:[play]};}
  });
  const id=await select(mac);
  const read=mac.observe(id);const rejected=assert.rejects(read,/바뀌/);
  await enter.promise;const take=mac.take(id);
  await assert.rejects(async()=>mac.observe(id),/직접/);
  await assert.rejects(mac.frame(id,{agent:true}),/직접/);
  hold.resolve();await rejected;assert.equal((await take).session.owner,'human');
  assert.equal((await mac.frame(id)).length,4);assert.equal((await mac.release(id)).session.owner,'agent');
});
test('Mac 권한과 현재 창의 선택 상태만 노출하고 MCP 주소에는 활성 세션을 고정한다',async()=>{
  const {mac}=connector(async command=>command==='status'?{screenRecording:false,accessibility:true}:undefined);
  const status=await mac.status();assert.equal(status.available,false);assert.equal(status.session,null);
  const {windows}=await mac.windows();await assert.rejects(mac.connect(windows[0].id),/권한/);
  const config=macMcpConfig('current-id','http://127.0.0.1:1234');
  assert.equal(config.env.WORKSPACE_MAC_SESSION,'current-id');assert.ok(config.args[0].endsWith('/mac-mcp.mjs'));
});
