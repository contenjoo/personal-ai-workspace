import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createGoogleConnector } from './google-connect.mjs';
import { InputError } from './store.mjs';

export const googleMcpPlugins = [
  {id:'drive', name:'Google Drive', serverName:'google-drive', tool:'google_drive_search_files'},
  {id:'calendar', name:'Google Calendar', serverName:'google-calendar', tool:'google_calendar_list_events'},
];

export function googleMcpConfig(service) {
  if (!googleMcpPlugins.some(plugin => plugin.id === service)) throw new InputError('알 수 없는 Google 플러그인입니다.');
  const args = [fileURLToPath(new URL('./google-mcp-server.mjs', import.meta.url)), service];
  const env = process.env.GYEOT_HOME ? {GYEOT_HOME:process.env.GYEOT_HOME} : undefined;
  return {command:process.execPath, args, ...(env ? {env} : {})};
}

function pluginEnvironment(overrides) {
  const env = {};
  for (const key of ['HOME','USERPROFILE','PATH','SystemRoot','TMPDIR','LANG','TZ',
    'NODE_EXTRA_CA_CERTS','GYEOT_HOME','GOOGLE_CLIENT_ID','GOOGLE_CLIENT_SECRET']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return {...env, ...overrides};
}

const version = '2025-11-25';
async function invoke(config, plugin, args, timeoutMs) {
  const generic = () => new InputError(plugin.name + ' MCP 플러그인에 연결할 수 없습니다. 커넥트에서 설정을 확인해 주세요.');
  const child = spawn(config.command, config.args, {env:pluginEnvironment(config.env), stdio:['pipe','pipe','ignore'], windowsHide:true});
  const lines = createInterface({input:child.stdout, crlfDelay:Infinity});
  let nextId = 0;
  let pending;
  let stopped;
  const closed = new Promise(resolve => child.once('close',resolve));
  function stop(error) {
    stopped ??= error;
    pending?.reject(stopped);
    pending = undefined;
  }
  child.on('error', () => stop(generic()));
  child.stdin.on('error', () => stop(generic()));
  child.once('close', () => stop(generic()));
  const deadline = setTimeout(() => stop(new InputError(plugin.name + ' MCP 조회 시간이 초과됐습니다. 다시 요청해 주세요.')), timeoutMs);
  let received = 0;
  child.stdout.on('data', chunk => {
    received += Buffer.byteLength(chunk);
    if (received > 2 * 1024 * 1024) stop(new InputError('MCP 응답이 너무 큽니다. 검색 범위를 좁혀 주세요.'));
  });
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return stop(generic()); }
    if (message?.jsonrpc !== '2.0') return stop(generic());
    if (!Object.hasOwn(message,'id') && typeof message.method === 'string') return;
    if (!pending || message.id !== pending.id || message.error || !message.result) return stop(generic());
    pending.resolve(message.result);
    pending = undefined;
  });
  function send(message) {
    child.stdin.write(JSON.stringify({jsonrpc:'2.0', ...message}) + '\n');
  }
  function rpc(method, params) {
    if (stopped) return Promise.reject(stopped);
    return new Promise((resolve,reject) => {
      const id = ++nextId;
      pending = {id, resolve, reject};
      send({id, method, params});
    });
  }
  try {
    const info = await rpc('initialize', {protocolVersion:version, capabilities:{}, clientInfo:{name:'personal-agent-workspace',version:'1'}});
    if (info.protocolVersion !== version || !info.capabilities?.tools) throw generic();
    send({method:'notifications/initialized'});
    const listing = await rpc('tools/list', {});
    if (!Array.isArray(listing.tools) || !listing.tools.some(tool => tool.name === plugin.tool)) throw generic();
    const result = await rpc('tools/call', {name:plugin.tool, arguments:args});
    if (result.isError) throw new InputError(result.content?.find(item => item.type === 'text')?.text || 'Google 도구를 실행하지 못했습니다.');
    if (!Array.isArray(result.structuredContent?.items) || typeof result.structuredContent.truncated !== 'boolean') throw generic();
    return result.structuredContent;
  } finally {
    clearTimeout(deadline);
    lines.close();
    child.stdin.end();
    const kill = setTimeout(() => child.kill('SIGKILL'), 750);
    try { await closed; } finally { clearTimeout(kill); }
  }
}

export function createGoogleMcpClient({status, configFor = googleMcpConfig, timeoutMs = 120_000} = {}) {
  function call(id, args) {
    const plugin = googleMcpPlugins.find(entry => entry.id === id);
    return invoke(configFor(id), plugin, args, timeoutMs);
  }
  return {
    status:status ?? createGoogleConnector().status,
    searchDrive:(args = {}) => call('drive',args),
    listEvents:(args = {}) => call('calendar',args),
  };
}
