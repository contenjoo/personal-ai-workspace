import { pathToFileURL } from 'node:url';
import { createGoogleConnector } from './google-connect.mjs';
import { googleMcpPlugins } from './google-mcp.mjs';
import { record, rpcError, serveStdioTools } from './mcp-stdio.mjs';
import { InputError } from './store.mjs';

const text = {type:'string'};
const day = {type:'string', pattern:'^\\d{4}-\\d{2}-\\d{2}$'};
const search = {
  query:{type:'string', maxLength:300, description:'검색어. 빈 문자열이면 최근 파일 또는 해당 기간의 전체 일정입니다.'},
  limit:{type:'integer', minimum:1, maximum:50, description:'돌려줄 최대 항목 수입니다.'},
};
const object = (properties,required = []) => ({type:'object',properties,required,additionalProperties:false});
function schemaFor(service) {
  const drive = service === 'drive';
  const inputSchema = drive ? object(search) : object({
    ...search, startDate:{...day, description:'조회 시작 현지 날짜, 포함.'},
    endDate:{...day, description:'조회 종료 현지 날짜, 미포함.'},
    timeZone:{type:'string',minLength:1,maxLength:100,description:'IANA 시간대. 생략하면 기기의 시간대를 사용합니다.'},
  },['startDate','endDate']);
  const fields = drive ? {title:text,url:text,mimeType:text,modifiedTime:text} :
    {title:text,url:text,start:text,end:text,allDay:{type:'boolean'}};
  const item = object(fields,Object.keys(fields));
  const outputSchema = object({items:{type:'array',items:item}, truncated:{type:'boolean'}},['items','truncated']);
  return {inputSchema, outputSchema};
}

function validateArgs(schema, args) {
  if (!record(args) || Object.keys(args).some(name => !Object.hasOwn(schema.properties,name))) {
    throw new InputError('도구에 표시된 검색 조건만 입력해 주세요.');
  }
  if (schema.required.some(name => !Object.hasOwn(args,name))) throw new InputError('일정의 시작 날짜와 종료 날짜가 필요합니다.');
  if (Object.hasOwn(args,'timeZone') && (typeof args.timeZone !== 'string' || !args.timeZone.length || args.timeZone.length > 100)) {
    throw new InputError('조회할 시간대를 IANA 이름으로 입력해 주세요.');
  }
  // The Google connector checks date validity, the date range, query text, and row limits.
}

export async function serveGoogleMcp(service, google = createGoogleConnector()) {
  const plugin = googleMcpPlugins.find(entry => entry.id === service);
  if (!plugin) throw new InputError('플러그인 이름으로 drive 또는 calendar를 지정해 주세요.');
  const drive = service === 'drive';
  const tool = {
    name:plugin.tool,
    description:drive
      ? 'Google Drive에서 파일명을 검색합니다. 제목, 원본 링크, 수정 시각과 형식을 반환합니다. 검색어를 생략하면 최근 파일을 조회합니다.'
      : 'Google 기본 캘린더에서 현지 날짜 범위 안의 일정과 원본 링크를 조회합니다. 종료 날짜는 포함하지 않습니다. 특정 일정은 검색어로 좁힐 수 있습니다.',
    annotations:{readOnlyHint:true, destructiveHint:false, idempotentHint:true, openWorldHint:true},
    ...schemaFor(service),
  };
  await serveStdioTools({
    serverInfo:{name:plugin.serverName, version:'1.0.0'}, tools:[tool],
    async callTool({name,arguments:args = {}}) {
      if (name !== tool.name) return rpcError(-32602, 'Unknown tool');
      try {
        validateArgs(tool.inputSchema,args);
        const result = drive ? await google.searchDrive(args) : await google.listEvents(args);
        return {result:{content:[{type:'text',text:JSON.stringify(result)}], structuredContent:result}};
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        return {result:{content:[{type:'text',text:error.message}],isError:true}};
      }
    },
  });
}

if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  try {
    await serveGoogleMcp(process.argv[2]);
  } catch (error) {
    console.error(error instanceof InputError ? error.message : 'Google MCP 서버를 시작하지 못했습니다.');
    process.exitCode = 1;
  }
}
