import { record, rpcError, serveStdioTools } from './mcp-stdio.mjs';
import { addTask, getPreferences, InputError } from './store.mjs';

const stringField = (minLength, maxLength) => ({ type: 'string', minLength, maxLength });
const eventFields = {
  title: stringField(1, 240),
  date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
  start: { type: 'string', pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$' },
  end: { type: 'string', pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$' },
  location: stringField(0, 1200),
};
const draftFields = { request: stringField(1, 8000), title: stringField(1, 240), body: stringField(1, 48000) };
const eventSchema = { type: 'object', properties: eventFields, required: Object.keys(eventFields), additionalProperties: false };
const tools = [
  {
    name: 'gyeot_preferences', description: '현재 요청에 적용할 저장된 사용자 선호를 읽습니다.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'gyeot_save_draft',
    description: '사용자가 저장을 요청한 초안과 선택한 하루 일정을 로컬 작업 기록에 저장합니다. 일정은 앱에서 .ics 파일로 내려받을 수 있습니다. date는 현지 날짜이며 start와 end는 해당 날짜의 24시간제 시각입니다. 장소를 모르면 location에 빈 문자열을 넣으세요.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object', properties: { ...draftFields, event: eventSchema },
      required: Object.keys(draftFields), additionalProperties: false,
    },
  },
];

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], isError };
}

function callTool({ name, arguments: args = {} }) {
  if (!tools.some(tool => tool.name === name)) return rpcError(-32602, 'Unknown tool');
  if (!record(args)) return rpcError(-32602, 'Expected an object for arguments');
  if (name === 'gyeot_preferences') {
    if (Object.keys(args).length) return { result: textResult('이 도구는 인수를 받지 않습니다.', true) };
    return { result: textResult(getPreferences() || '저장된 선호가 없습니다.') };
  }
  if (Object.keys(args).some(key => key !== 'event' && !Object.hasOwn(draftFields, key))) {
    return { result: textResult('지원하는 입력은 request, title, body, event입니다.', true) };
  }
  if (args.event !== undefined && (!record(args.event) ||
      Object.keys(args.event).some(key => !Object.hasOwn(eventFields, key)) ||
      !Object.keys(eventFields).every(key => Object.hasOwn(args.event, key)))) {
    return { result: textResult('일정에는 날짜, 시작·종료 시각, 제목, 장소가 필요합니다.', true) };
  }
  try {
    const task = addTask({ ...args, provider: 'native-mcp' });
    return { result: textResult('작업 기록에 저장했습니다. 기록 ID: ' + task.id) };
  } catch (error) {
    if (error instanceof InputError) return { result: textResult(error.message, true) };
    throw error;
  }
}

await serveStdioTools({serverInfo:{name:'gyeot', version:'0.1.0'}, tools, callTool});
