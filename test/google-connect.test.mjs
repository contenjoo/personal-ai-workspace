import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGoogleConnector } from '../google-connect.mjs';

const client = {clientId:'fixture.apps.googleusercontent.com', clientSecret:'fixture-secret'};
const origin = 'http://127.0.0.1:4817';
const drive = 'https://www.googleapis.com/auth/drive.metadata.readonly';
const calendar = 'https://www.googleapis.com/auth/calendar.events.readonly';
const reply = (data, status = 200) => Response.json(data, {status});
const tokens = (scope = drive + ' ' + calendar) => ({scope, access_token:'sample-access', refresh_token:'sample-refresh', expires_in:3600});

function fixture(t, fetchImpl, env = {}) {
  const home = mkdtempSync(join(tmpdir(), 'personal-agent-google-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  let clock = Date.parse('2026-12-02T01:00:00Z');
  const options = {home, fetchImpl, now:() => clock, env};
  const connector = createGoogleConnector(options);
  return {home, connector, options, advance:seconds => { clock += seconds * 1000; }};
}

function begin(connector) { return new URL(connector.begin({origin}).url); }
function finish(connector, url) { return connector.complete({origin, state:url.searchParams.get('state'), code:'sample-code'}); }
async function authorize(connector) {
  connector.configure(client);
  return finish(connector, begin(connector));
}

test('desktop OAuth uses PKCE, persists only accepted grants, never returns credentials in status', async t => {
  let auth, requests = 0;
  const {connector, options, home} = fixture(t, async (url, options) => {
    requests++;
    assert.equal(String(url), 'https://oauth2.googleapis.com/token');
    assert.equal(options.redirect, 'error');
    assert.equal(options.body.get('client_secret'), client.clientSecret);
    assert.equal(options.body.get('redirect_uri'), origin + '/auth/google/callback');
    assert.equal(options.body.get('grant_type'), 'authorization_code');
    assert.equal(createHash('sha256').update(options.body.get('code_verifier')).digest('base64url'), auth.searchParams.get('code_challenge'));
    return reply(tokens(drive));
  });
  assert.equal(connector.status().configured, false);
  connector.configure(client);
  auth = begin(connector);
  assert.equal(auth.origin, 'https://accounts.google.com');
  assert.equal(auth.searchParams.get('scope'), drive + ' ' + calendar);
  assert.equal(auth.searchParams.get('access_type'), 'offline');
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(auth.searchParams.has('client_secret'), false);
  const connected = await finish(connector, auth);
  assert.deepEqual(connected, {configured:true, configSource:'local', connected:true, drive:true, calendar:false});
  assert.deepEqual(createGoogleConnector(options).status(), connected);
  assert.equal(statSync(join(home, 'google-connector.sqlite')).mode & 0o777, 0o600);
  await assert.rejects(finish(connector, auth), /확인할 수 없습니다/);
  await assert.rejects(connector.listEvents({startDate:'2026-12-01', endDate:'2026-12-02'}), /조회 권한/);
  assert.equal(requests, 1);
  assert.deepEqual(connector.disconnect(), {...connected, connected:false, drive:false});
  assert.equal(createGoogleConnector(options).status().connected, false);
});

test('cancelled, outdated, wrong-origin and unrecognized callbacks never contact Google', async t => {
  let count = 0;
  const {connector, advance} = fixture(t, async () => { count++; return reply(tokens()); });
  connector.configure(client);
  assert.throws(() => connector.begin({origin:'https://example.org'}), /로컬 앱/);
  const first = begin(connector), second = begin(connector);
  await assert.rejects(finish(connector, first), /확인할 수 없습니다/);
  await assert.rejects(connector.complete({origin:'http://127.0.0.1:9999', state:second.searchParams.get('state'), code:'sample-code'}), /확인할 수 없습니다/);
  await assert.rejects(connector.complete({origin, state:second.searchParams.get('state'), error:'access_denied'}), /취소/);
  await assert.rejects(finish(connector, second), /확인할 수 없습니다/);
  const expired = begin(connector);
  advance(601);
  await assert.rejects(finish(connector, expired), /확인할 수 없습니다/);
  assert.equal(count, 0);
});

test('file search escapes query syntax, uses pagination, returns only metadata and marks incomplete results', async t => {
  let calls = 0;
  const {connector} = fixture(t, async (raw, options) => {
    const url = new URL(raw);
    if (url.hostname === 'oauth2.googleapis.com') return reply(tokens());
    calls++;
    assert.equal(url.pathname, '/drive/v3/files');
    assert.equal(options.headers.Authorization, 'Bearer sample-access');
    assert.equal(url.searchParams.get('q'), "trashed = false and name contains 'a\\'b\\\\c'");
    assert.equal(url.searchParams.has('access_token'), false);
    if (calls === 1) {
      assert.equal(url.searchParams.get('pageSize'), '2');
      return reply({files:[{id:'123', name:"a'b\\c 안건", webViewLink:'https://example.org/jump', mimeType:'text/plain', modifiedTime:'2026-12-02', ignored:'other'}], nextPageToken:'second'});
    }
    assert.equal(url.searchParams.get('pageToken'), 'second');
    assert.equal(url.searchParams.get('pageSize'), '1');
    return reply({files:[{id:'456', name:"a'b\\c 의사록", webViewLink:'https://docs.google.com/document/d/456/edit'}], nextPageToken:'third'});
  });
  await authorize(connector);
  const result = await connector.searchDrive({query:"a'b\\c", limit:2});
  assert.equal(calls, 2);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.items[0], {title:"a'b\\c 안건", url:'https://drive.google.com/open?id=123', mimeType:'text/plain', modifiedTime:'2026-12-02'});
  assert.equal(result.items[1].url, 'https://docs.google.com/document/d/456/edit');
});

test('calendar queries cover local days across DST and preserve all-day and timed events', async t => {
  const {connector} = fixture(t, async raw => {
    const url = new URL(raw);
    if (url.hostname === 'oauth2.googleapis.com') return reply(tokens(calendar));
    assert.equal(url.pathname, '/calendar/v3/calendars/primary/events');
    assert.equal(url.searchParams.get('timeMin'), '2026-03-08T05:00:00.000Z');
    assert.equal(url.searchParams.get('timeMax'), '2026-03-09T04:00:00.000Z');
    assert.equal(url.searchParams.get('timeZone'), 'America/New_York');
    assert.equal(url.searchParams.get('singleEvents'), 'true');
    assert.equal(url.searchParams.get('orderBy'), 'startTime');
    return reply({items:[
      {summary:'휴가', start:{date:'2026-03-08'}, end:{date:'2026-03-09'}},
      {summary:'미팅', start:{dateTime:'2026-03-08T12:00:00-04:00'}, end:{dateTime:'2026-03-08T13:00:00-04:00'}, htmlLink:'https://www.google.com/calendar/event?eid=sample'},
    ]});
  });
  await authorize(connector);
  const {items, truncated} = await connector.listEvents({startDate:'2026-03-08', endDate:'2026-03-09', timeZone:'America/New_York'});
  assert.equal(truncated, false);
  assert.deepEqual(items[0], {title:'휴가', start:'2026-03-08', end:'2026-03-09', allDay:true, url:''});
  assert.equal(items[1].allDay, false);
  await assert.rejects(connector.listEvents({startDate:'2026-02-30', endDate:'2026-03-01'}), /날짜/);
  await assert.rejects(connector.listEvents({startDate:'2026-03-08', endDate:'2026-03-08'}), /종료일/);
});

test('refresh is shared across lookups and invalid_grant removes expired authorization', async t => {
  let refreshes = 0;
  const {connector, advance} = fixture(t, async (raw, options) => {
    const url = new URL(raw);
    if (url.hostname === 'oauth2.googleapis.com') {
      if (options.body.get('grant_type') === 'authorization_code') return reply(tokens());
      assert.equal(options.body.get('refresh_token'), 'sample-refresh');
      refreshes++;
      if (refreshes > 1) return reply({error:'invalid_grant'}, 400);
      return reply({access_token:'new-sample', expires_in:3600});
    }
    assert.equal(options.headers.Authorization, 'Bearer new-sample');
    return reply({files:[]});
  });
  await authorize(connector);
  advance(3600);
  await Promise.all([connector.searchDrive(), connector.searchDrive()]);
  assert.equal(refreshes, 1);
  assert.equal(connector.status().connected, true);
  advance(3600);
  await assert.rejects(connector.searchDrive(), /만료/);
  assert.equal(connector.status().connected, false);
});

test('disconnect during token exchange cannot restore an old connection', async t => {
  let resolveToken;
  const {connector} = fixture(t, () => new Promise(resolve => { resolveToken = resolve; }));
  connector.configure(client);
  const completing = finish(connector, begin(connector));
  connector.disconnect();
  resolveToken(reply(tokens()));
  await assert.rejects(completing, /변경/);
  assert.equal(connector.status().connected, false);
});

test('environment credentials need no UI setup and cannot be overwritten from the UI', t => {
  const {connector} = fixture(t, async () => { throw Error('unexpected'); }, {GOOGLE_CLIENT_ID:client.clientId, GOOGLE_CLIENT_SECRET:client.clientSecret});
  assert.equal(connector.status().configSource, 'env');
  assert.throws(() => connector.configure(client), /환경 변수/);
  assert.equal(begin(connector).searchParams.get('client_id'), client.clientId);
});

test('Drive finds Korean substrings using recent metadata, deduplicates and reports the scan limit', async t => {
  let calls = 0;
  const {connector} = fixture(t, async raw => {
    const url = new URL(raw);
    if (url.hostname === 'oauth2.googleapis.com') return reply(tokens());
    calls++;
    assert.equal(url.searchParams.get('fields').includes('description'), false);
    if (calls === 1) {
      assert.equal(url.searchParams.get('q'), "trashed = false and name contains '제안서'");
      return reply({files:[{id:'prefix', name:'제안서 개요'}]});
    }
    assert.equal(url.searchParams.get('q'), 'trashed = false');
    assert.equal(url.searchParams.get('pageSize'), '100');
    if (calls === 2) {
      assert.equal(url.searchParams.has('pageToken'), false);
      return reply({files:[{id:'prefix', name:'제안서 개요'}, {id:'middle', name:'연간교육제안서.pdf'.normalize('NFD')}, {id:'other', name:'개인 자료'}], nextPageToken:'next'});
    }
    assert.equal(url.searchParams.get('pageToken'), 'next');
    return reply({nextPageToken:'unscanned'});
  });
  await authorize(connector);
  const result = await connector.searchDrive({query:'제안서'.normalize('NFD')});
  assert.equal(calls, 3);
  assert.deepEqual(result.items.map(x => x.title.normalize('NFC')), ['제안서 개요', '연간교육제안서.pdf']);
  assert.equal(result.truncated, true);
});

test('empty Google partial responses return an empty list for both services', async t => {
  const {connector} = fixture(t, async raw => new URL(raw).hostname === 'oauth2.googleapis.com' ? reply(tokens()) : reply({}));
  await authorize(connector);
  assert.deepEqual(await connector.searchDrive({query:'없는 자료'}), {items:[], truncated:false});
  assert.deepEqual(await connector.listEvents({startDate:'2026-12-02', endDate:'2026-12-03'}), {items:[], truncated:false});
});

function startPlugin(connector, service) {
  return new URL(connector.begin({origin,service}).url);
}
const days = {startDate:'2026-12-01', endDate:'2026-12-02'};

test('plugin consent, reauthorization and disconnect only affect the selected service', async t => {
  let tokenCount = 0;
  const received = [];
  const {connector, options} = fixture(t, async (raw, opts) => {
    if (new URL(raw).hostname === 'oauth2.googleapis.com') {
      tokenCount++;
      // Even if Google returns accumulated scopes, retain only the requested service.
      return reply({...tokens(), access_token:'granted-' + tokenCount});
    }
    received.push(opts.headers.Authorization);
    return reply({});
  });
  connector.configure(client);
  assert.throws(() => connector.begin({origin,service:'anything'}), /플러그인/);
  assert.throws(() => connector.disconnect(null), /플러그인/);
  const driveLogin = startPlugin(connector,'drive'), calendarLogin = startPlugin(connector,'calendar');
  assert.equal(driveLogin.searchParams.get('scope'),drive);
  assert.equal(calendarLogin.searchParams.get('scope'),calendar);
  const partial = await finish(connector,calendarLogin);
  assert.equal(partial.calendar,true);
  assert.equal(partial.drive,false);
  assert.equal((await finish(connector,driveLogin)).connected,true);
  const external = createGoogleConnector(options);
  await external.searchDrive();
  await external.listEvents(days);
  assert.deepEqual(received,['Bearer granted-2','Bearer granted-1']);
  const stale = startPlugin(connector,'drive');
  const freshCalendar = startPlugin(connector,'calendar');
  assert.equal(external.disconnect('drive').calendar,true);
  await assert.rejects(finish(connector,stale), /확인할 수 없습니다/);
  assert.equal((await finish(connector,freshCalendar)).calendar,true);
  await assert.rejects(external.searchDrive(), /조회 권한/);
  await external.listEvents(days);
  assert.equal(received.at(-1),'Bearer granted-3');
});

test('existing v0.3 grants migrate and refresh once across independent plugin connections', async t => {
  let refreshes = 0;
  const {connector, home, options, advance} = fixture(t, async (raw, opts) => {
    if (new URL(raw).hostname === 'oauth2.googleapis.com') {
      assert.equal(opts.body.get('refresh_token'),'legacy-refresh');
      refreshes++;
      await new Promise(r => setTimeout(r,25));
      return reply({access_token:'renewed',refresh_token:'rotated',expires_in:3600});
    }
    assert.equal(opts.headers.Authorization,'Bearer renewed');
    return reply({});
  });
  const file = join(home,'google-connector.sqlite');
  const seed = new DatabaseSync(file);
  seed.exec('CREATE TABLE google (id INTEGER PRIMARY KEY, client TEXT, grant_id TEXT, grant_json TEXT, revision INTEGER NOT NULL)');
  const oldGrant = {clientId:client.clientId,accessToken:'old',refreshToken:'legacy-refresh',expiresAt:options.now() - 1,scopes:[drive,calendar]};
  seed.prepare('INSERT INTO google VALUES(1,?,?,?,7)').run(JSON.stringify(client),'old-id',JSON.stringify(oldGrant,null,2));
  seed.close();
  const independent = createGoogleConnector(options);
  assert.deepEqual(independent.status(),{configured:true,configSource:'local',connected:true,drive:true,calendar:true});
  await Promise.all([connector.searchDrive(),independent.listEvents(days)]);
  assert.equal(refreshes,1);
  connector.disconnect('drive');
  assert.equal(independent.status().calendar,true);
  assert.equal(independent.status().drive,false);
  const db = new DatabaseSync(file);
  assert.equal(db.prepare('SELECT grant_json FROM google').get().grant_json,null);
  assert.equal(JSON.parse(db.prepare('SELECT data FROM google_grants').get().data).refreshToken,'rotated');
  advance(1);
  await independent.listEvents(days);
  assert.equal(refreshes,1);
  independent.disconnect('calendar');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM google_grants').get().n,0);
  db.close();
});

test('revoking one independently issued refresh token preserves the other account', async t => {
  let issued = 0, refreshes = 0;
  const {connector, options, advance} = fixture(t, async (raw, opts) => {
    if (new URL(raw).hostname !== 'oauth2.googleapis.com') return reply({});
    if (opts.body.get('grant_type') === 'authorization_code') {
      issued++;
      return reply({access_token:'initial-' + issued,refresh_token:'refresh-' + issued,expires_in:3600});
    }
    refreshes++;
    return opts.body.get('refresh_token') === 'refresh-1' ? reply({error:'invalid_grant'},400)
      : reply({access_token:'renewed-calendar',expires_in:3600});
  });
  connector.configure(client);
  await finish(connector,startPlugin(connector,'drive'));
  await finish(connector,startPlugin(connector,'calendar'));
  advance(3600);
  const external = createGoogleConnector(options);
  await assert.rejects(external.searchDrive(), /만료/);
  assert.equal(connector.status().drive,false);
  assert.equal(connector.status().calendar,true);
  assert.deepEqual(await connector.listEvents(days),{items:[],truncated:false});
  assert.equal(refreshes,2);
});
