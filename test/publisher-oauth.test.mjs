import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createGoogleConnector } from '../google-connect.mjs';

const origin = 'http://127.0.0.1:4817';
const client = {client_id:'publisher-fixture.apps.googleusercontent.com', client_secret:'fixture-desktop-key'};
const drive = 'https://www.googleapis.com/auth/drive.metadata.readonly';

function install(t) {
  const home = mkdtempSync(join(tmpdir(), 'publisher-oauth-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const path = join(home, 'google-desktop-client.json');
  const missing = join(home, 'absent.json');
  const save = data => writeFileSync(path, JSON.stringify(data), {mode:0o600});
  return {home,path,missing,save};
}

test('a publisher installation opens Google account selection without per-user client setup and gives its MCP access', async t => {
  const {home, path, missing, save} = install(t);
  save({installed:{...client, project_id:'fixture', auth_uri:'https://untrusted.invalid/oauth'}});
  const connector = createGoogleConnector({home, env:{}, publisherClientPath:path, fetchImpl:async (url, options) => {
    assert.equal(String(url),'https://oauth2.googleapis.com/token');
    assert.equal(options.body.get('client_secret'),client.client_secret);
    return Response.json({scope:drive, access_token:'fixture-access',expires_in:3600,refresh_token:'fixture-refresh'});
  }});
  const initial = connector.status();
  assert.deepEqual(initial,{configured:true,configSource:'publisher',connected:false,drive:false,calendar:false});
  assert.throws(() => connector.configure({clientId:client.client_id,clientSecret:client.client_secret}), /배포자/);
  const google = new URL(connector.begin({origin, service:'drive'}).url);
  assert.equal(google.origin,'https://accounts.google.com');
  assert.ok(google.searchParams.get('prompt').split(' ').includes('select_account'));
  assert.equal(google.searchParams.get('client_id'),client.client_id);
  assert.equal(google.searchParams.get('scope'),drive);
  assert.equal(google.searchParams.get('code_challenge_method'),'S256');
  assert.equal(google.toString().includes(client.client_secret),false);
  await connector.complete({origin,state:google.searchParams.get('state'),code:'fixture-code'});

  // The separately distributed server lives in another folder with no publisher JSON and no OAuth env variables.
  const external = createGoogleConnector({home, env:{}, publisherClientPath:missing, fetchImpl:async (url,options) => {
    assert.equal(url.startsWith('https://www.googleapis.com/drive/v3/files?'),true);
    assert.equal(options.headers.Authorization,'Bearer fixture-access');
    return Response.json({files:[{id:'fixture',name:'회의 기록'}]});
  }});
  assert.deepEqual(external.status(),{...initial,connected:true,drive:true});
  assert.equal((await external.searchDrive({limit:1})).items[0].title,'회의 기록');
  await assert.rejects(external.listEvents({startDate:'2026-01-01',endDate:'2026-01-02'}),/조회 권한/);
  assert.equal(external.disconnect('drive').configured,false);
  assert.deepEqual(connector.status(),initial);
});

test('an explicit mount overrides a bundled client, existing user and environment settings retain precedence', t => {
  const {home, path, missing, save} = install(t);
  save({installed:client});
  const mount = {GOOGLE_DESKTOP_CLIENT_FILE:path};
  assert.equal(createGoogleConnector({home,env:mount,publisherClientPath:missing}).status().configSource,'publisher');

  const local = createGoogleConnector({home,env:{},publisherClientPath:missing});
  const localId = 'previous.apps.googleusercontent.com';
  local.configure({clientId:localId, clientSecret:'fixture-previous'});
  const updated = createGoogleConnector({home,env:mount,publisherClientPath:path});
  assert.equal(updated.status().configSource,'local');
  assert.equal(new URL(updated.begin({origin,service:'drive'}).url).searchParams.get('client_id'),localId);
  const env = createGoogleConnector({home,publisherClientPath:path,env:{...mount, GOOGLE_CLIENT_ID:client.client_id,GOOGLE_CLIENT_SECRET:client.client_secret}});
  assert.equal(env.status().configSource,'env');
});

test('a bad or missing managed mount reports a safe error without echoing its contents or a path', t => {
  const {home, path, missing, save} = install(t);
  const connector = createGoogleConnector({home,env:{GOOGLE_DESKTOP_CLIENT_FILE:path},publisherClientPath:missing});
  for (const data of [{web:client},{type:'service_account',private_key:'SENSITIVE-CANARY'}, {installed:client,refresh_token:'SENSITIVE-CANARY'}]) {
    save(data);
    assert.throws(()=>connector.status(),error=>error.message.includes('데스크톱 앱') && !error.message.includes('CANARY') && !error.message.includes(path));
  }
  unlinkSync(path);
  assert.throws(()=>connector.status(), /설정 파일을 읽을 수 없습니다/);
  assert.equal(createGoogleConnector({home,env:{},publisherClientPath:missing}).status().configured,false);
});
