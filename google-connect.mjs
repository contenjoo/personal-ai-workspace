import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { InputError } from './store.mjs';

const scopes = {
  drive: 'https://www.googleapis.com/auth/drive.metadata.readonly',
  calendar: 'https://www.googleapis.com/auth/calendar.events.readonly',
};
const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const reconnect = '왼쪽 커넥트에서 Google 계정을 다시 연결해 주세요.';

function callbackUrl(origin) {
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin)) throw new InputError('로컬 앱에서 연결해 주세요.');
  return origin + '/auth/google/callback';
}

function limitRows(limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new InputError('조회 개수는 1개에서 50개까지입니다.');
  return limit;
}

function queryText(query) {
  if (typeof query !== 'string' || query.length > 300 || /[\u0000-\u001f]/.test(query)) {
    throw new InputError('검색어는 300자 이내로 입력해 주세요.');
  }
  return query.trim();
}

// Find the first instant of a local date. DST days can contain 23 or 25 hours.
function startOfDate(day, timeZone) {
  const utc = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(day + 'T00:00:00Z') : NaN;
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 10) !== day) {
    throw new InputError('일정 조회 날짜를 확인해 주세요.');
  }
  let format;
  try { format = new Intl.DateTimeFormat('sv-SE', {year:'numeric', month:'2-digit', day:'2-digit', timeZone}); }
  catch { throw new InputError('일정 조회 시간대를 확인해 주세요.'); }
  let lower = utc / 1000 - 36 * 3600, upper = utc / 1000 + 36 * 3600;
  while (lower < upper) {
    const mid = Math.floor((lower + upper) / 2);
    if (format.format(mid * 1000) < day) lower = mid + 1;
    else upper = mid;
  }
  if (format.format(lower * 1000) !== day) throw new InputError('시간대에서 해당 날짜를 찾을 수 없습니다.');
  return new Date(lower * 1000).toISOString();
}

function googleLink(raw, hosts) {
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password && hosts.includes(url.hostname)) return url.href;
  } catch {}
  return '';
}

function validClient(clientId, clientSecret) {
  return typeof clientId === 'string' && /^[A-Za-z0-9_-]{1,200}\.apps\.googleusercontent\.com$/.test(clientId) &&
    typeof clientSecret === 'string' && /^[!-~]{1,500}$/.test(clientSecret);
}

function installedClient(path, required) {
  let raw;
  try { raw = readFileSync(path, 'utf8'); }
  catch (error) {
    if (!required && error.code === 'ENOENT') return null;
    throw new InputError('작업실의 Google 연결 설정 파일을 읽을 수 없습니다. 관리자 설정을 확인해 주세요.');
  }
  let value;
  try { value = JSON.parse(raw); } catch {}
  const desktop = value?.installed;
  if (Object.keys(value || {}).length !== 1 || !validClient(desktop?.client_id, desktop?.client_secret)) {
    throw new InputError('작업실의 Google 연결에는 데스크톱 앱용 OAuth 설정 파일이 필요합니다.');
  }
  return {clientId:desktop.client_id, clientSecret:desktop.client_secret};
}

export function createGoogleConnector({
  home = process.env.GYEOT_HOME || join(homedir(), '.gyeot'),
  fetchImpl = globalThis.fetch,
  now = Date.now,
  env = process.env,
  publisherClientPath = new URL('./google-desktop-client.json', import.meta.url),
} = {}) {
  let db;
  const pending = new Map();
  const clock = () => Number(now());
  const services = Object.keys(scopes);

  function selected(service) {
    if (service === undefined) return services;
    if (typeof service !== 'string' || !Object.hasOwn(scopes, service)) throw new InputError('Google 플러그인을 선택해 주세요.');
    return [service];
  }

  function transaction(conn, work) {
    conn.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      conn.exec('COMMIT');
      return result;
    } catch (error) {
      conn.exec('ROLLBACK');
      throw error;
    }
  }

  function database() {
    if (db) return db;
    mkdirSync(home, {recursive:true, mode:0o700});
    const file = join(home, 'google-connector.sqlite');
    closeSync(openSync(file, 'a', 0o600));
    const conn = new DatabaseSync(file);
    try {
      conn.exec('PRAGMA busy_timeout=3500; PRAGMA secure_delete=ON; PRAGMA foreign_keys=ON');
      transaction(conn, () => {
        conn.exec(`CREATE TABLE IF NOT EXISTS google (
          id INTEGER PRIMARY KEY, client TEXT, grant_id TEXT, grant_json TEXT, revision INTEGER NOT NULL);
          INSERT OR IGNORE INTO google (id, revision) VALUES (1, 0);
          CREATE TABLE IF NOT EXISTS google_publisher (
            id INTEGER PRIMARY KEY CHECK(id=1), client TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS google_grants (
            id TEXT PRIMARY KEY, data TEXT NOT NULL, refresh_owner TEXT, refresh_until INTEGER);
          CREATE TABLE IF NOT EXISTS google_plugins (
            service TEXT PRIMARY KEY, grant_id TEXT REFERENCES google_grants(id) ON DELETE SET NULL,
            revision INTEGER NOT NULL DEFAULT 0);`);
        if (conn.prepare('SELECT 1 FROM google_plugins LIMIT 1').get()) return;
        // An existing two-scope token is stored once. Each plugin can release its reference independently.
        const legacy = conn.prepare('SELECT grant_id, grant_json FROM google WHERE id=1').get();
        const grant = JSON.parse(legacy.grant_json);
        const id = legacy.grant_id || randomUUID();
        if (grant) conn.prepare('INSERT INTO google_grants (id,data) VALUES (?,?)').run(id, legacy.grant_json);
        for (const service of services) {
          conn.prepare('INSERT INTO google_plugins (service,grant_id) VALUES (?,?)')
            .run(service, grant?.scopes.includes(scopes[service]) ? id : null);
        }
        conn.exec('UPDATE google SET grant_id=NULL, grant_json=NULL WHERE id=1');
        clearUnusedGrants(conn);
      });
    } catch (error) { conn.close(); throw error; }
    db = conn;
    return db;
  }

  function clearUnusedGrants(conn) {
    conn.exec('DELETE FROM google_grants WHERE NOT EXISTS (SELECT 1 FROM google_plugins WHERE grant_id=google_grants.id)');
    conn.exec('DELETE FROM google_publisher WHERE NOT EXISTS (SELECT 1 FROM google_grants)');
  }
  function readClient() {
    if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) {
      return {client:{clientId:env.GOOGLE_CLIENT_ID, clientSecret:env.GOOGLE_CLIENT_SECRET}, configSource:'env'};
    }
    const conn = database();
    const local = JSON.parse(conn.prepare('SELECT client FROM google WHERE id=1').get().client);
    if (local) return {client:local, configSource:'local'};
    const file = env.GOOGLE_DESKTOP_CLIENT_FILE;
    const publisher = installedClient(file || publisherClientPath, Boolean(file));
    if (publisher) return {client:publisher, configSource:'publisher'};
    // An independently installed MCP process shares this private store with the desktop app.
    const cached = conn.prepare('SELECT client FROM google_publisher WHERE id=1').get();
    return cached ? {client:JSON.parse(cached.client), configSource:'publisher'} : {client:null, configSource:null};
  }
  function readGrant(service, client) {
    const row = database().prepare(`SELECT p.grant_id, g.data FROM google_plugins AS p
      JOIN google_grants AS g ON g.id=p.grant_id WHERE p.service=?`).get(service);
    if (!row) return {};
    const grant = JSON.parse(row.data);
    return grant.clientId === client?.clientId && grant.scopes.includes(scopes[service])
      ? {grant, grantId:row.grant_id, stored:row.data} : {};
  }
  function status() {
    const {client, configSource} = readClient();
    const active = service => {
      const {grant} = readGrant(service, client);
      return Boolean(grant && (grant.refreshToken || grant.expiresAt > clock()));
    };
    const drive = active('drive'), calendar = active('calendar');
    return {configured:Boolean(client), configSource, connected:drive || calendar, drive, calendar};
  }
  function configure({clientId, clientSecret} = {}) {
    const current = readClient();
    if (current.configSource === 'env') throw new InputError('이 앱의 Google 클라이언트는 서버 환경 변수에서 관리합니다.');
    if (current.configSource === 'publisher') throw new InputError('Google 연결은 작업실의 배포자 설정에서 관리합니다.');
    if (!validClient(clientId, clientSecret)) {
      throw new InputError('Google 데스크톱 앱의 클라이언트 ID와 보안 비밀번호를 확인해 주세요.');
    }
    if (current.client?.clientId !== clientId || current.client?.clientSecret !== clientSecret) {
      const conn = database();
      transaction(conn, () => {
        conn.prepare('UPDATE google SET client=? WHERE id=1').run(JSON.stringify({clientId, clientSecret}));
        conn.exec('UPDATE google_plugins SET grant_id=NULL, revision=revision+1');
        clearUnusedGrants(conn);
      });
      pending.clear();
    }
    return status();
  }
  function disconnect(service) {
    const requests = selected(service), conn = database();
    transaction(conn, () => {
      for (const key of requests) {
        conn.prepare('UPDATE google_plugins SET grant_id=NULL, revision=revision+1 WHERE service=?').run(key);
      }
      clearUnusedGrants(conn);
    });
    for (const [key, flow] of pending) {
      if (flow.services.some(s => requests.includes(s))) pending.delete(key);
    }
    return status();
  }
  function begin({origin, service}) {
    const requests = selected(service);
    const redirect = callbackUrl(origin);
    const conn = database();
    const {client} = readClient();
    if (!client) throw new InputError('먼저 Google 데스크톱 앱의 OAuth 클라이언트를 설정해 주세요.');
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    const revisions = transaction(conn, () => requests.map(key =>
      conn.prepare('UPDATE google_plugins SET revision=revision+1 WHERE service=? RETURNING revision').get(key).revision));
    for (const [key, flow] of pending) {
      if (flow.expiresAt <= clock() || flow.services.some(s => requests.includes(s))) pending.delete(key);
    }
    pending.set(state, {verifier, redirect, services:requests, revisions, clientId:client.clientId, expiresAt:clock() + 10 * 60_000});
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({
      client_id:client.clientId, redirect_uri:redirect, response_type:'code', access_type:'offline',
      prompt:'consent select_account', scope:requests.map(s => scopes[s]).join(' '), state,
      code_challenge_method:'S256', code_challenge:createHash('sha256').update(verifier).digest('base64url'),
    }).toString();
    return {url:url.href};
  }
  async function request(url, options) {
    try { return await fetchImpl(url, {...options, redirect:'error', signal:AbortSignal.timeout(15_000)}); }
    catch { throw new InputError('Google에 접속하지 못했습니다. 네트워크를 확인한 뒤 다시 시도해 주세요.'); }
  }
  async function tokenRequest(client, values, lease) {
    const response = await request(tokenEndpoint, {method:'POST', body:new URLSearchParams({
      client_id:client.clientId, client_secret:client.clientSecret, ...values,
    })});
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (data.error === 'invalid_grant') {
        if (lease) database().prepare('DELETE FROM google_grants WHERE id=? AND refresh_owner=?').run(lease.id,lease.owner);
        throw new InputError('Google 인증이 만료되었습니다. ' + reconnect);
      }
      if (data.error === 'invalid_client') throw new InputError('Google OAuth 클라이언트 ID와 보안 비밀번호를 확인해 주세요.');
      throw new InputError('Google에서 인증을 완료하지 못했습니다. ' + reconnect);
    }
    if (typeof data.access_token !== 'string' || !data.access_token || !(Number(data.expires_in) > 0)) {
      throw new InputError('Google 인증 응답이 올바르지 않습니다. ' + reconnect);
    }
    return data;
  }
  function credentials(clientId, data, allowedScopes, previous = {}) {
    const granted = typeof data.scope === 'string' ? data.scope.split(/\s+/) : allowedScopes;
    return {
      clientId, accessToken:data.access_token, expiresAt:clock() + Number(data.expires_in) * 1000,
      refreshToken:data.refresh_token || previous.refreshToken || '', scopes:allowedScopes.filter(scope => granted.includes(scope)),
    };
  }
  async function complete({origin, state, code, error}) {
    const flow = pending.get(state);
    const conn = database();
    const {client, configSource} = readClient();
    const current = () => flow.services.every((key, i) =>
      conn.prepare('SELECT revision FROM google_plugins WHERE service=?').get(key).revision === flow.revisions[i]);
    if (!flow || flow.clientId !== client?.clientId || flow.redirect !== callbackUrl(origin) || !current() || flow.expiresAt <= clock()) {
      throw new InputError('Google 연결 요청을 확인할 수 없습니다. ' + reconnect);
    }
    pending.delete(state);
    if (error || typeof code !== 'string' || !code || code.length > 4096) {
      throw new InputError('Google 연결이 취소됐습니다. 연결하려면 다시 시작해 주세요.');
    }
    const data = await tokenRequest(client, {
      grant_type:'authorization_code', code, redirect_uri:flow.redirect, code_verifier:flow.verifier,
    });
    const grant = credentials(client.clientId, data, flow.services.map(key => scopes[key]));
    if (!grant.scopes.length) throw new InputError('Google 동의 화면에서 요청한 플러그인의 조회 권한을 선택해 주세요.');
    transaction(conn, () => {
      if (!current()) throw new InputError('Google 연결 설정이 변경되었습니다. ' + reconnect);
      if (configSource === 'publisher') {
        conn.prepare('INSERT INTO google_publisher (id,client) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET client=excluded.client')
          .run(JSON.stringify(client));
      }
      const id = randomUUID();
      conn.prepare('INSERT INTO google_grants (id,data) VALUES (?,?)').run(id,JSON.stringify(grant));
      for (const key of flow.services) {
        conn.prepare('UPDATE google_plugins SET grant_id=? WHERE service=?').run(grant.scopes.includes(scopes[key]) ? id : null, key);
      }
      clearUnusedGrants(conn);
    });
    return status();
  }
  async function access(scope, rejectedToken) {
    const service = services.find(key => scopes[key] === scope);
    const conn = database();
    const {client} = readClient();
    const {grantId:id} = readGrant(service, client);
    if (!id) throw new InputError('이 서비스의 Google 조회 권한이 필요합니다. ' + reconnect);
    const owner = randomUUID();
    const deadline = Date.now() + 38_000;
    // A migrated grant may be used by two separate stdio processes. Only the lease owner refreshes it.
    while (Date.now() < deadline) {
      const {grant, grantId, stored} = readGrant(service, client);
      if (id !== grantId) throw new InputError('Google 연결이 변경되었습니다. ' + reconnect);
      if (grant.expiresAt > clock() + 30_000 && grant.accessToken !== rejectedToken) return grant.accessToken;
      if (!grant.refreshToken) throw new InputError('Google 인증이 만료되었습니다. ' + reconnect);
      const wallClock = Date.now();
      const claimed = conn.prepare(`UPDATE google_grants SET refresh_owner=?, refresh_until=?
        WHERE id=? AND data=? AND (refresh_owner IS NULL OR refresh_until<=?)`)
        .run(owner, wallClock + 18_000, id, stored, wallClock).changes;
      if (!claimed) {
        await new Promise(resolve => setTimeout(resolve, 75));
        continue;
      }
      try {
        const data = await tokenRequest(client, {grant_type:'refresh_token', refresh_token:grant.refreshToken}, {id,owner});
        const updated = credentials(client.clientId, data, grant.scopes, grant);
        const saved = conn.prepare('UPDATE google_grants SET data=?, refresh_owner=NULL, refresh_until=NULL WHERE id=? AND refresh_owner=?')
          .run(JSON.stringify(updated), id, owner);
        if (!saved.changes || readGrant(service, client).grantId !== id) throw new InputError('Google 연결이 변경되었습니다. ' + reconnect);
        return updated.accessToken;
      } finally {
        conn.prepare('UPDATE google_grants SET refresh_owner=NULL, refresh_until=NULL WHERE id=? AND refresh_owner=?').run(id,owner);
      }
    }
    throw new InputError('Google 인증을 갱신하는 중입니다. 잠시 뒤 다시 조회해 주세요.');
  }
  async function api(url, scope) {
    const send = token => request(url.href, {headers:{Authorization:'Bearer ' + token, Accept:'application/json'}});
    const token = await access(scope);
    let response = await send(token);
    if (response.status === 401) {
      const renewed = await access(scope, token);
      response = await send(renewed);
    }
    const data = await response.json().catch(() => null);
    if (response.ok && data && typeof data === 'object') return data;
    const reasons = [...(data?.error?.errors || []), ...(data?.error?.details || [])].map(row => row.reason);
    if (response.status === 429 || reasons.some(r => /quota|rateLimit/i.test(r))) throw new InputError('Google 조회 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.');
    if (reasons.includes('accessNotConfigured') || reasons.includes('SERVICE_DISABLED')) {
      throw new InputError('Google Cloud 프로젝트에서 이 서비스의 API를 사용 설정해 주세요.');
    }
    if (response.status === 403) throw new InputError('Google에서 조회 권한을 거부했습니다. 계정 권한과 API 설정을 확인해 주세요.');
    if (response.status === 401) throw new InputError('Google 인증을 확인하지 못했습니다. ' + reconnect);
    throw new InputError('Google 조회에 실패했습니다. 잠시 후 다시 시도해 주세요.');
  }
  async function pages({url, scope, field, sizeParam, limit, convert, accept = () => true, batchSize, maxPages = 5}) {
    const items = [];
    let token, incomplete = false;
    for (let page = 0; page < maxPages && items.length < limit; page++) {
      url.searchParams.set(sizeParam, String(batchSize || limit - items.length));
      if (token) url.searchParams.set('pageToken', token);
      const data = await api(url, scope);
      const rows = data[field] === undefined ? [] : data[field];
      if (!Array.isArray(rows)) throw new InputError('Google 조회 결과 형식을 확인할 수 없습니다.');
      incomplete ||= Boolean(data.incompleteSearch);
      for (const row of rows) {
        if (!accept(row)) continue;
        if (items.length === limit) { incomplete = true; break; }
        items.push(convert(row));
      }
      token = data.nextPageToken;
      if (!token) break;
    }
    return {items, truncated:incomplete || Boolean(token)};
  }
  async function searchDrive({query = '', limit = 20} = {}) {
    const term = queryText(query).normalize('NFC');
    const maximum = limitRows(limit);
    const url = new URL('https://www.googleapis.com/drive/v3/files');
    const escaped = term.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
    url.search = new URLSearchParams({
      q:term ? "trashed = false and name contains '" + escaped + "'" : 'trashed = false',
      fields:'nextPageToken,incompleteSearch,files(id,name,mimeType,modifiedTime,webViewLink)',
      orderBy:'modifiedTime desc', spaces:'drive', supportsAllDrives:'true', includeItemsFromAllDrives:'true',
    }).toString();
    const seen = new Set();
    const termLower = term.toLowerCase();
    const options = {scope:scopes.drive, field:'files', sizeParam:'pageSize', accept:file => {
      if (seen.has(file.id) || !String(file.name || '').normalize('NFC').toLowerCase().includes(termLower)) return false;
      seen.add(file.id);
      return true;
    }, convert:file => ({
      title:String(file.name || '제목 없는 파일').slice(0, 500),
      url:googleLink(file.webViewLink, ['drive.google.com', 'docs.google.com', 'sheets.google.com', 'slides.google.com']) ||
        (file.id ? 'https://drive.google.com/open?id=' + encodeURIComponent(file.id) : ''),
      mimeType:file.mimeType || '', modifiedTime:file.modifiedTime || '',
    })};
    const indexed = await pages({...options, url, limit:maximum});
    if (!term) return indexed;
    // Drive's name index only matches prefixes. Complete a substring search on the
    // most recent 200 titles without fetching content or forwarding unrelated names.
    if (indexed.items.length === maximum) return {...indexed, truncated:true};
    url.searchParams.set('q', 'trashed = false');
    url.searchParams.delete('pageToken');
    const recent = await pages({...options, url, limit:maximum - indexed.items.length, batchSize:100, maxPages:2});
    return {items:[...indexed.items, ...recent.items], truncated:indexed.truncated || recent.truncated};
  }
  async function listEvents({startDate, endDate, query = '', timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, limit = 30} = {}) {
    const timeMin = startOfDate(startDate, timeZone), timeMax = startOfDate(endDate, timeZone);
    if (timeMin >= timeMax) throw new InputError('일정 조회 종료일은 시작일 이후여야 합니다.');
    const url = new URL('https://www.googleapis.com/calendar/v3/calendars/primary/events');
    url.search = new URLSearchParams({
      timeMin, timeMax, timeZone, singleEvents:'true', orderBy:'startTime', showDeleted:'false',
      fields:'nextPageToken,items(summary,start,end,htmlLink)',
    }).toString();
    const term = queryText(query);
    if (term) url.searchParams.set('q', term);
    return pages({url, scope:scopes.calendar, field:'items', sizeParam:'maxResults', limit:limitRows(limit), convert:event => ({
      title:String(event.summary || '제목 없는 일정').slice(0, 500),
      url:googleLink(event.htmlLink, ['calendar.google.com', 'www.google.com']),
      start:event.start?.dateTime || event.start?.date || '', end:event.end?.dateTime || event.end?.date || '',
      allDay:Boolean(event.start?.date),
    })});
  }
  return {status, configure, begin, complete, disconnect, searchDrive, listEvents};
}
