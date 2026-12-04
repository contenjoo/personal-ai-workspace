import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import test from 'node:test';
import {createCanvaConnector, canvaMcpResource} from '../canva-connect.mjs';

const origin = 'http://127.0.0.1:4817';
const client = {clientId:'OC-workspace-app', clientSecret:'app-local-secret'};
const grant = {token_type:'Bearer', scope:'design:meta:read', expires_in:3600, access_token:'access-1', refresh_token:'refresh-1'};
function fixture(t, fetchImpl, extra) {
  const home = mkdtempSync(join(tmpdir(),'workspace-canva-test-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  let time = Date.now();
  const options = {home, fetchImpl, env:{}, now:()=>time,...extra};
  const create = ()=>createCanvaConnector(options);
  return {home, create, app:create(), advance:ms=>{time+=ms;}};
}
function begin(app) {
  return new URL(app.begin({origin}).authorizationUrl);
}
function finish(app, url) {
  return app.complete({origin, state:url.searchParams.get('state'), code:'returned-code'});
}

test('공식 Canva 원격 MCP OAuth 주소, 조회 범위, PKCE 교환 및 계정별 토큰 저장', async t=>{
  let exchanged, posted;
  const {home, create, app} = fixture(t,async(url,opts)=>{
    assert.equal(url,'https://api.canva.com/auth/v1/oauth/token');
    assert.equal(opts.redirect,'error');
    assert.equal(opts.headers.Authorization,'Basic '+Buffer.from(client.clientId+':'+client.clientSecret).toString('base64'));
    exchanged=opts.body.get('code_verifier');
    posted=Object.fromEntries(opts.body);
    return Response.json(grant);
  });
  assert.deepEqual(app.status(),{configured:false,managed:false,connected:false,contentAuthorized:false});
  assert.throws(()=>begin(app),/먼저/);
  app.configure(client);
  const url=begin(app);
  assert.equal(url.origin+url.pathname,'https://www.canva.com/api/oauth/authorize');
  assert.equal(url.searchParams.get('redirect_uri'),origin+'/auth/canva/callback');
  assert.equal(url.searchParams.get('response_type'),'code');
  assert.equal(url.searchParams.get('scope'),'design:meta:read');
  assert.equal(url.searchParams.get('resource'),canvaMcpResource);
  assert.equal(url.searchParams.get('code_challenge_method'),'S256');
  assert.ok(!url.href.includes(client.clientSecret));
  await assert.rejects(app.complete({origin:'http://127.0.0.1:81',state:url.searchParams.get('state'),code:'c'}),/달라졌/);
  assert.equal((await finish(app,url)).connected,true);
  assert.equal(createHash('sha256').update(exchanged).digest('base64url'),url.searchParams.get('code_challenge'));
  assert.equal(posted.grant_type,'authorization_code');assert.equal(posted.resource,canvaMcpResource);
  assert.equal(posted.redirect_uri,origin+'/auth/canva/callback');
  assert.equal(statSync(join(home,'canva-connector.sqlite')).mode&0o777,0o600);
  assert.equal(await create().accessToken(),'access-1');
  assert.ok(!JSON.stringify(app.status()).includes(client.clientId));
  await assert.rejects(finish(app,url),/달라졌/);
});

test('OAuth 요청 교체·만료·취소 및 연결 해제 후 늦게 도착한 코드가 계정을 살리지 않는다', async t=>{
  const held=Promise.withResolvers();
  const {create,app,advance}=fixture(t,()=>held.promise);
  app.configure(client);
  const first=begin(app), second=begin(app);
  await assert.rejects(finish(app,first),/달라졌/);
  await assert.rejects(app.complete({origin,state:second.searchParams.get('state'),error:'access_denied'}),/취소/);
  await assert.rejects(finish(app,second),/달라졌/);
  const expired=begin(app);advance(11*60_000);
  await assert.rejects(finish(app,expired),/만료/);
  const pending=finish(app,begin(app));
  create().disconnect();
  held.resolve(Response.json(grant));
  await assert.rejects(pending,/변경/);
  assert.equal(app.status().connected,false);
});

test('두 프로세스가 갱신 토큰을 함께 쓰려 해도 한 번만 교환하며 최신 토큰만 반환한다', async t=>{
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  let refreshCalls=0;
  const {create,app,advance}=fixture(t,async(_url,opts)=>{
    if(opts.body.get('grant_type')==='authorization_code') return Response.json(grant);
    assert.equal(opts.body.get('refresh_token'),'refresh-1');
    refreshCalls++;
    entered.resolve();
    await release.promise;
    return Response.json({...grant,access_token:'access-2',refresh_token:'refresh-2'});
  });
  app.configure(client);await finish(app,begin(app));advance(3_700_000);
  const a=app.accessToken(), b=create().accessToken({forceRefresh:true});
  await entered.promise;release.resolve();
  assert.deepEqual(await Promise.all([a,b]),['access-2','access-2']);
  assert.equal(await create().accessToken({rejectedToken:'access-1'}),'access-2');
  assert.equal(refreshCalls,1);
});

test('늦은 갱신이 새로 연결한 Canva 계정 토큰을 덮어쓰거나 지우지 않는다', async t=>{
  const held=Promise.withResolvers(), entered=Promise.withResolvers();
  let logins=0;
  const {app,create}=fixture(t,async(_url,opts)=>{
    if(opts.body.get('grant_type')==='authorization_code') return Response.json({...grant,access_token:'account-'+(++logins)});
    entered.resolve();await held.promise;
    return Response.json({error:'invalid_grant'},{status:400});
  });
  app.configure(client);await finish(app,begin(app));
  const old=app.accessToken({forceRefresh:true});await entered.promise;
  const second=create();second.disconnect();await finish(second,begin(second));
  held.resolve();await assert.rejects(old,/인증/);
  assert.equal(await app.accessToken(),'account-2');
});

test('환경 변수 설정과 사용자가 부여한 조회 권한을 검증한다',async t=>{
  const {app}=fixture(t,()=>Response.json({...grant,scope:'asset:read'}),{env:{
    WORKSPACE_CANVA_CLIENT_ID:client.clientId, WORKSPACE_CANVA_CLIENT_SECRET:client.clientSecret,
  }});
  assert.deepEqual(app.status(),{configured:true,managed:true,connected:false,contentAuthorized:false});
  assert.throws(()=>app.configure(client),/환경 변수/);
  assert.throws(()=>app.begin({origin:'http://localhost:4817'}),/로컬/);
  await assert.rejects(finish(app,begin(app)),/조회 권한/);
  assert.equal(app.status().connected,false);
});

test('기존 조회 grant는 추가 동의를 거절하거나 일부 권한만 받아도 계속 작동한다', async t => {
  const allScopes = 'design:meta:read design:content:read design:content:write';
  let issued = grant;
  const {app, create, home} = fixture(t, () => Response.json(issued));
  app.configure(client);
  await finish(app, begin(app));
  // A release before content permissions did not persist scopes on the grant.
  const old = new DatabaseSync(join(home, 'canva-connector.sqlite'));
  old.exec("UPDATE canva SET grant_data=json_remove(grant_data,'$.scopes')");
  old.close();
  assert.equal(create().status().contentAuthorized, false);
  const upgrade = () => new URL(app.begin({origin, content:true}).authorizationUrl);
  const denied = upgrade();
  assert.equal(denied.searchParams.get('scope'), allScopes);
  await assert.rejects(app.complete({origin,state:denied.searchParams.get('state'),error:'access_denied'}), /취소/);
  assert.equal(await app.accessToken(), grant.access_token);
  issued = {...grant, scope:'design:meta:read design:content:read', access_token:'partial'};
  await assert.rejects(finish(app, upgrade()), /권한을 모두 승인/);
  assert.equal(await create().accessToken(), grant.access_token);
  assert.equal(create().status().contentAuthorized, false);
  issued = {...grant, scope:allScopes, access_token:'with-content'};
  assert.equal((await finish(app, upgrade())).contentAuthorized, true);
  assert.equal(await create().accessToken(), 'with-content');
});

test('scope를 생략한 OAuth 응답은 요청 범위를 유지하며 갱신에서 권한이 줄면 상태에 반영한다', async t => {
  let issued = {...grant};
  delete issued.scope;
  const {app, create} = fixture(t, () => Response.json(issued));
  app.configure(client);
  const upgrade = new URL(app.begin({origin,content:true}).authorizationUrl);
  await finish(app, upgrade);
  assert.equal(create().status().contentAuthorized, true);
  issued = {...issued, access_token:'renewed'};
  assert.equal(await app.accessToken({forceRefresh:true}), 'renewed');
  assert.equal(create().status().contentAuthorized, true);
  issued = {...grant, access_token:'metadata-only'};
  assert.equal(await app.accessToken({forceRefresh:true}), 'metadata-only');
  assert.equal(create().status().connected, true);
  assert.equal(create().status().contentAuthorized, false);
});
