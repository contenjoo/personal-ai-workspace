import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { InputError } from './store.mjs';

// Canva advertises these endpoints from its MCP protected-resource and authorization-server metadata.
export const canvaMcpResource = 'https://api.canva.com/connect/v1/mcp';
const authorizeUrl = 'https://www.canva.com/api/oauth/authorize';
const tokenUrl = 'https://api.canva.com/auth/v1/oauth/token';
const requiredScopes = ['design:meta:read'];
const contentScopes = ['design:content:read', 'design:content:write'];
const reconnect = '커넥트에서 Canva 계정을 다시 연결해 주세요.';

function callbackUrl(origin) {
  if (typeof origin !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) ||
      Number(origin.split(':').at(-1)) > 65535) throw new InputError('로컬 작업실에서 Canva를 연결해 주세요.');
  return origin + '/auth/canva/callback';
}

function validClient(id, secret) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,255}$/.test(id) &&
    typeof secret === 'string' && /^[!-~]{1,1024}$/.test(secret);
}

export function createCanvaConnector({
  home = process.env.GYEOT_HOME || join(homedir(), '.gyeot'),
  env = process.env, fetchImpl = globalThis.fetch, now = Date.now,
} = {}) {
  let conn, pending;
  function db() {
    if (conn) return conn;
    mkdirSync(home, {recursive:true, mode:0o700});
    const file = join(home, 'canva-connector.sqlite');
    closeSync(openSync(file, 'a', 0o600));
    chmodSync(file, 0o600);
    const opened = new DatabaseSync(file);
    try {
      opened.exec('PRAGMA busy_timeout=3500; PRAGMA secure_delete=ON');
      opened.exec(
        'CREATE TABLE IF NOT EXISTS canva (' +
        'id INTEGER PRIMARY KEY CHECK(id=1), client TEXT, version INTEGER NOT NULL DEFAULT 0,' +
        'grant_id TEXT, grant_data TEXT, refresh_owner TEXT, refresh_until INTEGER);' +
        'INSERT OR IGNORE INTO canva(id) VALUES(1)'
      );
    } catch (error) { opened.close(); throw error; }
    conn = opened;
    return conn;
  }
  function read() {
    const row = db().prepare('SELECT * FROM canva WHERE id=1').get();
    const managed = Boolean(env.WORKSPACE_CANVA_CLIENT_ID || env.WORKSPACE_CANVA_CLIENT_SECRET);
    const client = managed ? {clientId:env.WORKSPACE_CANVA_CLIENT_ID, clientSecret:env.WORKSPACE_CANVA_CLIENT_SECRET} :
      JSON.parse(row.client);
    const configured = validClient(client?.clientId, client?.clientSecret);
    const saved = JSON.parse(row.grant_data);
    const grant = configured && saved?.clientId === client.clientId ? saved : null;
    return {managed, client, configured, grant, row};
  }
  function status() {
    const {configured, managed, grant} = read();
    const connected = Boolean(grant && (grant.refreshToken || grant.expiresAt > now()));
    const contentAuthorized = connected && contentScopes.every(scope => grant.scopes?.includes(scope));
    return {configured, managed, connected, contentAuthorized};
  }
  function configure({clientId, clientSecret} = {}) {
    const current = read();
    if (current.managed) throw new InputError('Canva 앱 자격 증명은 작업실의 서버 환경 변수에서 관리합니다.');
    if (!validClient(clientId, clientSecret)) throw new InputError('Canva 작업실 앱의 클라이언트 ID와 시크릿을 확인해 주세요.');
    if (current.client?.clientId !== clientId || current.client?.clientSecret !== clientSecret) {
      db().prepare('UPDATE canva SET client=?, version=version+1, grant_id=NULL, grant_data=NULL,' +
        ' refresh_owner=NULL, refresh_until=NULL WHERE id=1').run(JSON.stringify({clientId, clientSecret}));
      pending = undefined;
    }
    return status();
  }
  function disconnect() {
    pending = undefined;
    db().exec('UPDATE canva SET version=version+1, grant_id=NULL, grant_data=NULL, refresh_owner=NULL, refresh_until=NULL WHERE id=1');
    return status();
  }
  function begin({origin, content = false}) {
    const redirect = callbackUrl(origin);
    const {client, configured} = read();
    if (!configured) throw new InputError('먼저 작업실용 Canva 앱의 클라이언트 ID와 시크릿을 설정해 주세요.');
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    const {version} = db().prepare('UPDATE canva SET version=version+1 WHERE id=1 RETURNING version').get();
    const scopes = content === true ? [...requiredScopes, ...contentScopes] : requiredScopes;
    pending = {state, redirect, verifier, scopes, clientId:client.clientId, expires:now()+10*60_000, version};
    const url = new URL(authorizeUrl);
    url.search = new URLSearchParams({
      response_type:'code', client_id:client.clientId, redirect_uri:redirect, state,
      code_challenge:createHash('sha256').update(verifier).digest('base64url'), code_challenge_method:'S256',
      resource:canvaMcpResource, scope:scopes.join(' '),
    }).toString();
    return {authorizationUrl:url.href};
  }
  async function tokenRequest(client, params, refreshOwner) {
    const basic = Buffer.from(client.clientId + ':' + client.clientSecret).toString('base64');
    let response;
    try {
      response = await fetchImpl(tokenUrl, {method:'POST', redirect:'error', signal:AbortSignal.timeout(12_000),
        headers:{Authorization:'Basic '+basic, Accept:'application/json','Content-Type':'application/x-www-form-urlencoded'},
        body:new URLSearchParams({...params, resource:canvaMcpResource})});
    } catch { throw new InputError('Canva 인증 서버에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.'); }
    const result = await response.json().catch(()=>null);
    if (!response.ok) {
      if (result?.error === 'invalid_grant' && refreshOwner) {
        db().prepare('UPDATE canva SET grant_id=NULL, grant_data=NULL, refresh_owner=NULL, refresh_until=NULL WHERE id=1 AND refresh_owner=?')
          .run(refreshOwner);
      }
      if (result?.error === 'invalid_client') throw new InputError('Canva 앱의 클라이언트 ID와 시크릿을 확인해 주세요.');
      throw new InputError('Canva에서 인증을 완료하지 못했습니다. '+reconnect);
    }
    if (!result || typeof result.access_token !== 'string' || !result.access_token ||
      !Number.isFinite(Number(result.expires_in)) || Number(result.expires_in) <= 0 ||
      (result.token_type && String(result.token_type).toLowerCase() !== 'bearer')) {
      throw new InputError('Canva 인증 응답을 확인할 수 없습니다. '+reconnect);
    }
    return result;
  }
  function asGrant(clientId, data, requestedScopes, prior) {
    // An omitted scope on exchange means the requested scope; on refresh it means the previous grant.
    const scopes = data.scope === undefined ? (prior?.scopes ?? requestedScopes) :
      typeof data.scope === 'string' ? data.scope.split(/\s+/).filter(Boolean) : [];
    if (!requiredScopes.every(scope => scopes.includes(scope))) {
      throw new InputError('Canva 디자인 조회 권한이 필요합니다. '+reconnect);
    }
    if (!requestedScopes.every(scope => scopes.includes(scope))) {
      throw new InputError('Canva 디자인 편집·내보내기 권한을 모두 승인해 주세요.');
    }
    return {clientId, scopes, accessToken:data.access_token, refreshToken:data.refresh_token || prior?.refreshToken || '',
      expiresAt:now()+Number(data.expires_in)*1000};
  }
  async function complete({origin, state, code, error}) {
    const {client, configured, row} = read();
    const flow = pending;
    if (!flow || !configured || flow.state !== state || flow.redirect !== callbackUrl(origin) ||
        flow.expires <= now() || flow.version !== row.version || flow.clientId !== client.clientId) {
      throw new InputError('Canva 연결 요청이 만료되었거나 달라졌습니다. '+reconnect);
    }
    pending = undefined;
    if (error || typeof code !== 'string' || !code || code.length > 8192) throw new InputError('Canva 인증이 취소되었거나 코드를 받지 못했습니다.');
    const data = await tokenRequest(client, {grant_type:'authorization_code', code, redirect_uri:flow.redirect, code_verifier:flow.verifier});
    const grant = asGrant(client.clientId, data, flow.scopes);
    const success = db().prepare('UPDATE canva SET grant_id=?, grant_data=?, refresh_owner=NULL, refresh_until=NULL' +
      ' WHERE id=1 AND version=?').run(randomUUID(), JSON.stringify(grant), flow.version);
    if (!success.changes) throw new InputError('Canva 연결 설정이 변경되었습니다. '+reconnect);
    return status();
  }
  async function accessToken({forceRefresh=false, rejectedToken}={}) {
    const first = read();
    if (!first.grant) throw new InputError('Canva 계정이 연결되어 있지 않습니다. '+reconnect);
    const grantId = first.row.grant_id;
    const rejected = rejectedToken || (forceRefresh ? first.grant.accessToken : undefined);
    const owner = randomUUID();
    const deadline = Date.now()+36_000;
    while (Date.now() < deadline) {
      const {row, grant, client} = read();
      if (!grant || row.grant_id !== grantId) throw new InputError('Canva 계정 연결이 변경되었습니다. '+reconnect);
      if (grant.expiresAt > now()+30_000 && grant.accessToken !== rejected) return grant.accessToken;
      if (!grant.refreshToken) throw new InputError('Canva 인증이 만료되었습니다. '+reconnect);
      // Rotating refresh tokens are single-use. One process claims the current token; others reread the saved result.
      const wallClock = Date.now();
      const claimed = db().prepare('UPDATE canva SET refresh_owner=?, refresh_until=? WHERE id=1 AND grant_id=? AND grant_data=?' +
        ' AND (refresh_owner IS NULL OR refresh_until<=?)').run(owner, wallClock+18_000, grantId, row.grant_data, wallClock);
      if (!claimed.changes) { await delay(75); continue; }
      try {
        const data = await tokenRequest(client, {grant_type:'refresh_token', refresh_token:grant.refreshToken}, owner);
        const updated = asGrant(client.clientId, data, requiredScopes, grant);
        const saved = db().prepare('UPDATE canva SET grant_data=?, refresh_owner=NULL, refresh_until=NULL' +
          ' WHERE id=1 AND grant_id=? AND refresh_owner=?').run(JSON.stringify(updated), grantId, owner);
        if (!saved.changes) throw new InputError('Canva 계정 연결이 변경되었습니다. '+reconnect);
        return updated.accessToken;
      } finally {
        db().prepare('UPDATE canva SET refresh_owner=NULL, refresh_until=NULL WHERE id=1 AND refresh_owner=?').run(owner);
      }
    }
    throw new InputError('Canva 인증을 갱신하고 있습니다. 잠시 후 다시 시도해 주세요.');
  }
  return {status, configure, begin, complete, disconnect, accessToken};
}
