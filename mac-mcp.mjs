import {fileURLToPath} from 'node:url';
import {serveStdioTools,record,rpcError} from './mcp-stdio.mjs';

const noArgs={type:'object',properties:{},additionalProperties:false};
const tools=[
  {name:'mac_window_observe',description:'Read visible labels and current action references for the Mac window selected in the workspace.',inputSchema:noArgs,annotations:{readOnlyHint:true}},
  {name:'mac_window_frame',description:'Get one JPEG of the selected Mac window.',inputSchema:noArgs,annotations:{readOnlyHint:true}},
  {name:'mac_window_action',description:'Perform an offered action on a current element reference, then read the selected window again.',
    inputSchema:{type:'object',properties:{kind:{type:'string',enum:['press','increment','decrement','search']},ref:{type:'string',minLength:1},text:{type:'string',maxLength:256}},required:['kind','ref'],additionalProperties:false}},
];
export function macMcpConfig(id,origin) {
  return {command:process.execPath,args:[fileURLToPath(new URL('./mac-mcp.mjs',import.meta.url))],env:{WORKSPACE_MAC_SESSION:id,WORKSPACE_URL:origin}};
}
export async function serveMacMcp({url=process.env.WORKSPACE_URL,id=process.env.WORKSPACE_MAC_SESSION}={}) {
  let base;
  try {base=new URL(url);} catch {throw Error('작업실 주소를 확인해 주세요.');}
  if(base.protocol!=='http:' || base.hostname!=='127.0.0.1' || !base.port || base.username || base.password || base.pathname!=='/' || base.search || base.hash || !/^[a-f0-9-]{36}$/.test(id || '')) throw Error('작업실에 연결된 Mac 창의 MCP 설정을 복사해 주세요.');
  await serveStdioTools({serverInfo:{name:'workspace-mac-window',version:'1.0.0'},tools,async callTool({name,arguments:args={}}) {
    const operation={mac_window_observe:'observe',mac_window_frame:'frame',mac_window_action:'act'}[name];
    if(!Object.hasOwn({mac_window_observe:1,mac_window_frame:1,mac_window_action:1},name)) return rpcError(-32602,'Unknown tool');
    if(!record(args) || (operation!=='act' && Object.keys(args).length)) return rpcError(-32602,'Invalid arguments');
    try {
      const result=await fetch(base.origin+'/api/mac/agent',{method:'POST',redirect:'error',signal:AbortSignal.timeout(25000),
        headers:{Origin:base.origin,'Content-Type':'application/json'},body:JSON.stringify({operation,id,...(operation==='act'?{action:args}:{})})});
      const data=await result.json();
      if(!result.ok) throw Error(data.error || 'Mac 창 작업을 처리하지 못했습니다.');
      if(operation==='frame') return {result:{content:[{type:'image',data:data.jpeg,mimeType:'image/jpeg'}]}};
      return {result:{structuredContent:data,content:[{type:'text',text:JSON.stringify(data)}]}};
    } catch(error) {return {result:{isError:true,content:[{type:'text',text:error.message}]}};}
  }});
}
if (import.meta.main) {
  serveMacMcp().catch(error=>{console.error(error.message);process.exitCode=1;});
}
