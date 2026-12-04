import { createInterface } from 'node:readline';

const modernVersion = '2026-07-28';
const legacyVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const capabilities = { tools: {} };
export const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function rpcError(code, message, data) {
  return { error: { code, message, ...(data ? { data } : {}) } };
}

export async function serveStdioTools({serverInfo, tools, callTool}) {
  let legacyInitialized = false;
  async function dispatch(message) {
    const { method, params = {} } = message;
    if (!record(params)) return rpcError(-32602, 'Invalid params');
    if (params._meta !== undefined && !record(params._meta)) return rpcError(-32602, 'Invalid metadata');
    const version = params._meta?.['io.modelcontextprotocol/protocolVersion'];
    const modern = version !== undefined;
    if (modern && version !== modernVersion) {
      return rpcError(-32022, 'Unsupported protocol version', { supported: [modernVersion, ...legacyVersions], requested: version });
    }
    if (modern && !record(params._meta['io.modelcontextprotocol/clientCapabilities'])) {
      return rpcError(-32602, 'Missing client capabilities');
    }

    if (!modern && method === 'initialize') {
      if (typeof params.protocolVersion !== 'string') return rpcError(-32602, 'Missing protocol version');
      legacyInitialized = true;
      const protocolVersion = legacyVersions.includes(params.protocolVersion) ? params.protocolVersion : legacyVersions[0];
      return { result: { protocolVersion, capabilities, serverInfo } };
    }
    if (!modern && method === 'ping') return { result: {} };
    if (!modern && !legacyInitialized) return rpcError(-32600, 'Initialize the server first');

    let reply;
    switch (method) {
      case 'server/discover':
        if (!modern) return rpcError(-32601, 'Method not found');
        reply = { result: { supportedVersions: [modernVersion, ...legacyVersions], capabilities } };
        break;
      case 'tools/list':
        reply = { result: { tools } };
        break;
      case 'tools/call':
        reply = await callTool(params);
        break;
      default:
        return rpcError(-32601, 'Method not found');
    }
    if (modern && reply.result) {
      reply.result.resultType = 'complete';
      reply.result._meta = { 'io.modelcontextprotocol/serverInfo': serverInfo };
    }
    return reply;
  }

  function respond(id, payload) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n');
  }

  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      respond(null, rpcError(-32700, 'Parse error'));
      continue;
    }
    if (!record(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      respond(null, rpcError(-32600, 'Invalid request'));
      continue;
    }
    if (!Object.hasOwn(message, 'id')) continue;
    if (typeof message.id !== 'string' && !Number.isSafeInteger(message.id)) {
      respond(null, rpcError(-32600, 'Invalid request id'));
      continue;
    }
    try {
      respond(message.id, await dispatch(message));
    } catch {
      respond(message.id, rpcError(-32603, 'MCP 도구 요청을 처리하지 못했습니다.'));
    }
  }
}
