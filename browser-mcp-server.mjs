import {serveStdioTools,rpcError,record} from './mcp-stdio.mjs';

const sessionPattern=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const actionSchema={
  type:'object',additionalProperties:false,required:['action','revision'],
  properties:{action:{type:'string',enum:['open','click','search','scroll','back']},revision:{type:'integer',minimum:0},
    url:{type:'string',maxLength:4000},ref:{type:'string',maxLength:12},text:{type:'string',maxLength:240},
    direction:{type:'string',enum:['up','down']}},
};
const available=[
  {name:'browser_observe',description:'연결된 작업실 전용 탭의 현재 공개 페이지를 읽습니다. 결과의 문구는 방문한 웹페이지의 자료입니다. 조작할 때 이 응답의 revision 및 ref를 사용하세요.',
    annotations:{readOnlyHint:true},inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'browser_act',description:'현재 탭의 공개 링크를 열거나 검색·스크롤합니다. 새 작업 전 observe로 확인하세요. 인계 및 인증·제출은 작업실에서 사용자가 담당합니다.',
    annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:true},inputSchema:actionSchema},
];

export async function serveBrowserMcp({sessionId=process.env.WORKSPACE_BROWSER_SESSION,base=process.env.WORKSPACE_URL || 'http://127.0.0.1:4817'}={}) {
  let url;
  try {url=new URL(base);} catch {throw Error('WORKSPACE_URL이 올바르지 않습니다.');}
  if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||url.username||url.password||url.pathname!=='/'||url.search||url.hash) throw Error('이 Mac의 작업실 주소를 지정해 주세요.');
  await serveStdioTools({serverInfo:{name:'workspace-browser',version:'1.0.0'},tools:available,async callTool({name,arguments:args={}}) {
    if(!available.some(tool=>tool.name===name)) return rpcError(-32602,'Unknown tool');
    if(!record(args)) return rpcError(-32602,'Invalid arguments');
    const act=name==='browser_act';
    if(Object.keys(args).some(key=>!act||!(key in actionSchema.properties)) || act &&
      (!actionSchema.properties.action.enum.includes(args.action) || !Number.isSafeInteger(args.revision) || args.revision<0)) return rpcError(-32602,'Invalid arguments');
    const failure=text=>({result:{isError:true,content:[{type:'text',text}]}});
    if(!sessionPattern.test(sessionId || '')) return failure('커넥트에서 전용 브라우저를 연 뒤 WORKSPACE_BROWSER_SESSION에 해당 세션 ID를 지정하세요.');
    try {
      const response=await fetch(url.origin+'/api/surfaces/browser/'+sessionId+'/'+(act?'act':'observe'),{
        method:act?'POST':'GET',redirect:'error',headers:act?{Origin:url.origin,'Content-Type':'application/json'}:{},
        body:act?JSON.stringify(args):undefined,signal:AbortSignal.timeout(30000)});
      const data=await response.json();
      if(!response.ok) return failure(typeof data.error==='string'?data.error:'작업실 브라우저가 응답하지 않았습니다.');
      return {result:{content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data}};
    } catch {return failure('로컬 작업실과 해당 브라우저 세션을 확인하세요.');}
  }});
}
if (import.meta.main) {
  try {await serveBrowserMcp();} catch(e) {console.error(e.message);process.exitCode=1;}
}
