import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { chmod, mkdir, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

import { visibleModels } from './chat-models.mjs';

const issuer = 'https://auth.openai.com';
const api = 'https://api.openai.com/v1';
const auth = issuer + '/api/accounts';
const planScope = 'chatgpt.tokens.use.direct';
const scopes = 'openid profile email offline_access resource.invoke ' + planScope;
const registered = 'dynamic_agent_client';
let pending;
let loginGeneration = 0;
let serial = Promise.resolve();
const activeCalls = new Set();

const random = () => randomBytes(32).toString('base64url');
const dir = () => process.env.GYEOT_HOME || join(homedir(), '.gyeot');

// A write transaction also serializes rotating refresh tokens across local server processes.
async function withStore(change, action) {
  const filename = join(dir(), 'chatgpt.sqlite');
  const operation = async () => {
    await mkdir(dir(), { recursive: true, mode: 0o700 });
    const fd = await open(filename, 'a', 0o600);
    await fd.close();
    await chmod(filename, 0o600);
    const db = new DatabaseSync(filename);
    try {
      db.exec('PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS account_store (id INTEGER PRIMARY KEY, data TEXT NOT NULL)');
      if (change) db.exec('BEGIN IMMEDIATE');
      const row = db.prepare('SELECT data FROM account_store WHERE id = 1').get();
      const state = row ? JSON.parse(row.data) : { host: '', active: '', last: '', accounts: [] };
      const value = await action(state);
      if (change) {
        db.prepare('INSERT OR REPLACE INTO account_store(id, data) VALUES (1, ?)').run(JSON.stringify(state));
        db.exec('COMMIT');
      }
      return value;
    } catch (error) {
      if (error.errcode === 5) throw new Error('다른 창에서 연결을 갱신하는 중입니다. 잠시 후 다시 시도하세요.');
      throw error;
    } finally { db.close(); }
  };
  const next = serial.then(operation);
  serial = next.catch(() => {});
  return next;
}

function form(url, fields, timeout = 12000) {
  return fetch(url, {
    method: 'POST', redirect: 'error', body: new URLSearchParams(fields), signal: AbortSignal.timeout(timeout),
  });
}

function publicLabel(account, index) {
  return (account.email || 'ChatGPT 계정') + ' · ' + (index + 1);
}

export async function chatgptProvider() {
  return withStore(false, data => {
    const a = data.accounts.find(row => row.id === data.active);
    const available = !!(a?.tokens?.access && a.tokens.granted.includes(planScope) &&
      (a.tokens.refresh || a.tokens.expiry > Date.now()));
    return {
      id: 'chatgpt', label: 'ChatGPT', available, connected: !!a?.tokens,
      loginCommand: null, activeAccountId: a?.id || null,
      accounts: data.accounts.map((row, i) => ({ id: row.id, label: publicLabel(row, i) })),
      detail: available ? '이 앱에서 ' + publicLabel(a, data.accounts.indexOf(a)) + '의 ChatGPT 플랜을 사용합니다.'
        : a?.tokens ? '계정이 인증되었습니다. ChatGPT 플랜 사용 권한을 연결하세요.'
        : 'ChatGPT 계정으로 로그인해 이 앱의 플랜 사용을 승인하세요.',
    };
  });
}

export async function startLogin(origin, selection) {
  const callback = new URL('/auth/callback', origin);
  if (callback.protocol !== 'http:' || callback.hostname !== '127.0.0.1' || callback.username || callback.password) {
    throw new Error('127.0.0.1의 로컬 앱에서 로그인하세요.');
  }
  const ticket = await withStore(true, data => {
    data.host ||= 'urn:uuid:' + randomUUID();
    const saved = selection === 'new' ? undefined : data.accounts.find(a => a.id === (selection || data.active || data.last));
    if (selection && selection !== 'new' && !saved) throw new Error('선택한 계정이 없습니다.');
    return { host: data.host, id: saved?.id, identityOnly: !!saved?.tokens && !saved.tokens.granted.includes(planScope) };
  });
  const attempt = {
    ...ticket, generation: ++loginGeneration, state: random(), nonce: random(), verifier: random(), callback: callback.href, expires: Date.now() + 600000,
  };
  const params = new URLSearchParams({
    client_id: attempt.id || registered, ext_agent_host_id: attempt.host, response_type: 'code',
    redirect_uri: attempt.callback, scope: scopes, resource: api, state: attempt.state, nonce: attempt.nonce,
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url'),
  });
  if (!attempt.id) params.set('agent_name_hint', '개인 작업실');
  if (attempt.identityOnly) params.set('prompt', 'consent');
  pending = attempt;
  return { url: auth + '/authorize?' + params };
}

async function verifyIdentity(jwt, clientId, nonce) {
  try {
    const parts = jwt.split('.');
    if (parts.length !== 3) throw Error();
    const [header, claims] = parts.slice(0, 2).map(s => JSON.parse(Buffer.from(s, 'base64url').toString('utf8')));
    if (header.alg !== 'RS256' || !header.kid || header.crit) throw Error();
    const res = await fetch(issuer + '/.well-known/jwks.json', { redirect: 'error', signal: AbortSignal.timeout(12000) });
    if (!res.ok) throw Error();
    const { keys } = await res.json();
    const key = keys.find(k => k.kid === header.kid && k.kty === 'RSA' && (!k.use || k.use === 'sig') && (!k.alg || k.alg === 'RS256'));
    if (!key || !verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), createPublicKey({ key, format: 'jwk' }), Buffer.from(parts[2], 'base64url'))) throw Error();
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const now = Date.now() / 1000;
    if (claims.iss !== issuer || !audiences.includes(clientId) ||
        ((audiences.length > 1 || claims.azp !== undefined) && claims.azp !== clientId) ||
        claims.nonce !== nonce || !Number.isFinite(claims.exp) || claims.exp <= now ||
        (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now + 60)) ||
        typeof claims.sub !== 'string' || !claims.sub) throw Error();
    return { subject: claims.sub, email: typeof claims.email === 'string' ? claims.email : '' };
  } catch { throw new Error('OpenAI가 서명한 계정 정보를 확인하지 못했습니다. 다시 로그인하세요.'); }
}

function credentials(response, old) {
  if (typeof response.access_token !== 'string' || !response.access_token ||
      typeof response.token_type !== 'string' || response.token_type.toLowerCase() !== 'bearer' ||
      !Number.isFinite(response.expires_in) || response.expires_in <= 0) {
    throw new Error('OpenAI가 유효한 연결 정보를 반환하지 않았습니다.');
  }
  return {
    access: response.access_token, refresh: response.refresh_token || old?.refresh || '',
    granted: typeof response.scope === 'string' ? response.scope.split(/\s+/) : old?.granted || [],
    expiry: Date.now() + response.expires_in * 1000,
  };
}

export async function finishLogin(url) {
  const a = pending;
  if (!a || a.expires < Date.now() || url.origin + url.pathname !== a.callback ||
      url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== a.state) {
    throw new Error('만료되었거나 확인할 수 없는 로그인 요청입니다. 이 앱에서 다시 시작하세요.');
  }
  pending = undefined;
  if (url.searchParams.has('error')) throw new Error('ChatGPT 연결을 승인하지 않았습니다.');
  const callbackClient = url.searchParams.get('client_id');
  const id = callbackClient || a.id;
  const code = url.searchParams.get('code');
  if (!id || id === registered || id.length > 256 || !code || code.length > 8192 ||
      (a.id && a.id !== id) || url.searchParams.getAll('client_id').length > 1 || url.searchParams.getAll('code').length !== 1) {
    throw new Error('로그인 응답의 등록 정보를 확인할 수 없습니다.');
  }
  await withStore(true, data => {
    if (!data.accounts.some(row => row.id === id)) data.accounts.push({ id });
    data.last = id;
  });
  const response = await form(auth + '/oauth/token', {
    grant_type: 'authorization_code', client_id: id, code, code_verifier: a.verifier, redirect_uri: a.callback, resource: api,
  });
  if (!response.ok) throw new Error('로그인이 완료되지 않았습니다. 이 앱에서 다시 연결하세요.');
  const tokens = await response.json();
  const identity = await verifyIdentity(tokens.id_token, id, a.nonce);
  const attached = credentials(tokens);
  return withStore(true, data => {
    if (a.generation !== loginGeneration) throw new Error('새 연결 요청으로 이전 로그인이 취소되었습니다.');
    const account = data.accounts.find(row => row.id === id);
    if (account.subject && account.subject !== identity.subject) throw new Error('기존 등록과 다른 계정으로 인증되었습니다.');
    Object.assign(account, identity, { tokens: attached });
    data.last = data.active = id;
    return { enabled: attached.granted.includes(planScope) };
  });
}

export async function disconnect() {
  loginGeneration++;
  pending = undefined;
  for (const call of activeCalls) call.abort();
  return withStore(true, async data => {
    const a = data.accounts.find(row => row.id === data.active);
    let revoked = !a?.tokens?.refresh;
    if (!revoked) {
      for (let i = 0; i < 2; i++) {
        try {
          const r = await form(auth + '/oauth/revoke', {
            token: a.tokens.refresh, token_type_hint: 'refresh_token', client_id: a.id,
          }, 4500);
          revoked = r.status === 200;
          if (revoked || r.status < 500) break;
        } catch { /* Keep the token until the next revocation attempt. */ }
        if (i === 0) await delay(300);
      }
    }
    if (a) delete a.tokens;
    data.active = '';
    return { revoked, message: revoked ? 'ChatGPT 연결을 해제했습니다.'
      : '이 기기의 연결을 해제했습니다. ChatGPT 설정에서 원격 접근 해제를 확인하세요.' };
  });
}

async function accessToken() {
  const token = await withStore(true, async data => {
    const a = data.accounts.find(row => row.id === data.active);
    if (!a?.tokens?.granted.includes(planScope)) return null;
    if (a.tokens.expiry - Date.now() > 15000) return a.tokens.access;
    if (!a.tokens.refresh) return null;
    const response = await form(auth + '/oauth/token', {
      grant_type: 'refresh_token', client_id: a.id, refresh_token: a.tokens.refresh, resource: api,
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const reason = body.error?.code || body.error;
      if (['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused'].includes(reason)) {
        delete a.tokens;
        return null;
      }
      throw new Error('ChatGPT 연결을 갱신하지 못했습니다. 잠시 후 다시 시도하세요.');
    }
    a.tokens = credentials(body, a.tokens);
    return a.tokens.granted.includes(planScope) ? a.tokens.access : null;
  });
  if (!token) throw new Error('ChatGPT 연결을 다시 승인해 주세요.');
  return token;
}

function httpError(status) {
  if (status === 429) return new Error('ChatGPT 사용 한도에 도달했습니다. ChatGPT 설정의 사용량을 확인하세요.');
  if (status === 401 || status === 403) return new Error('ChatGPT 계정의 플랜 사용 권한을 확인하고 다시 연결하세요.');
  return new Error('ChatGPT 요청을 완료하지 못했습니다. 잠시 후 다시 시도하세요.');
}

async function completedText(body,onUsage) {
  const decoder = new TextDecoder();
  let buffer = '', output = '', size = 0;
  function handle(block) {
    const payload = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
    if (!payload || payload === '[DONE]') return false;
    const event = JSON.parse(payload);
    if (['response.completed','response.failed','response.incomplete'].includes(event.type) && event.response?.usage) onUsage?.(event.response.usage);
    if (event.type === 'response.output_text.delta') output += event.delta;
    if (event.type === 'response.completed' && event.response?.status === 'completed') {
      if (!output) output = (event.response.output || []).flatMap(item => item.content || [])
        .filter(part => part.type === 'output_text').map(part => part.text).join('');
      return true;
    }
    if (['error', 'response.failed', 'response.incomplete'].includes(event.type)) {
      const code = event.response?.error?.code || event.error?.code || event.code;
      if (code === 'subscription_sharing_usage_unavailable') throw new Error('현재 ChatGPT 플랜 사용량을 확인할 수 없습니다. 잠시 후 다시 시도하세요.');
      throw httpError(code === 'subscription_sharing_usage_limit_exceeded' ? 429 : 500);
    }
    return false;
  }
  for await (const chunk of body) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('ChatGPT 응답이 너무 큽니다. 요청을 나누어 주세요.');
    buffer += decoder.decode(chunk, { stream: true });
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop();
    for (const block of blocks) if (handle(block)) return output;
  }
  buffer += decoder.decode();
  if (buffer && handle(buffer)) return output;
  throw new Error('ChatGPT 응답이 완료되기 전에 연결이 종료되었습니다.');
}

export async function chatgptModels() {
  const token = await accessToken();
  const response = await fetch(api + '/models', {headers:{Authorization:'Bearer ' + token},redirect:'error',signal:AbortSignal.timeout(6000)});
  if (!response.ok) throw httpError(response.status);
  return visibleModels((await response.json()).models);
}

export async function sendPlanRequest({ instructions, input, schema, requestedModel = '', onUsage }) {
  const abort = new AbortController();
  activeCalls.add(abort);
  try {
    const token = await accessToken();
    const options = {
      headers: { Authorization: 'Bearer ' + token }, redirect: 'error',
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(120000)]),
    };
    const listing = await fetch(api + '/models', options);
    if (!listing.ok) throw httpError(listing.status);
    const { models } = await listing.json();
    const model = visibleModels(models).find(m => !requestedModel || m.id === requestedModel)?.id;
    if (!model) throw new Error('이 계정에서 이 앱에서 사용할 수 있는 ChatGPT 모델이 없습니다.');
    const r = await fetch(api + '/responses', { ...options, method: 'POST',
      headers: { ...options.headers, 'Content-Type': 'application/json' },
      // Plan-usage preview documents instructions and text input. Validate the resulting JSON in the caller.
      body: JSON.stringify({
        model, store: false, stream: true,
        instructions: instructions + '\n아래 JSON Schema에 맞는 JSON 객체 하나만 출력하세요. 마크다운이나 부가 설명은 생략하세요.\n' + JSON.stringify(schema),
        input: [{ role: 'user', content: input }],
      }),
    });
    if (!r.ok) throw httpError(r.status);
    return await completedText(r.body,onUsage);
  } finally {
    activeCalls.delete(abort);
  }
}

