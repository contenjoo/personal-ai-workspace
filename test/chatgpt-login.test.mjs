import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { planTask } from '../agent.mjs';
import { chatgptProvider, disconnect, finishLogin, startLogin } from '../chatgpt-login.mjs';

const origin = 'http://127.0.0.1:4178';
const clientId = 'oaiapp_fixture';
const scope = 'openid resource.invoke chatgpt.tokens.use.direct';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
const event = { title: '일정', date: '2026-12-03', start: '13:00', end: '14:00', location: '회의실' };
const answer = { title: '내일 일정', body: '오후 1시 회의입니다.', event };

function idToken(auth, nonce) {
  const encode = object => Buffer.from(JSON.stringify(object)).toString('base64url');
  const prefix = encode({ alg: 'RS256', kid: jwk.kid }) + '.' + encode({
    iss: 'https://auth.openai.com', aud: clientId, sub: 'fixture-user',
    exp: Date.now() / 1000 + 300, nonce: nonce ?? auth.get('nonce'),
  });
  return prefix + '.' + sign('RSA-SHA256', Buffer.from(prefix), privateKey).toString('base64url');
}

async function fixture(t, { granted = scope, invalidNonce, streamFailure } = {}) {
  const storage = await mkdtemp(join(tmpdir(), 'gyeot-sign-in-'));
  const savedHome = process.env.GYEOT_HOME;
  process.env.GYEOT_HOME = storage;
  t.after(async () => {
    if (savedHome === undefined) delete process.env.GYEOT_HOME;
    else process.env.GYEOT_HOME = savedHome;
    await rm(storage, { recursive: true, force: true });
  });
  const { url } = await startLogin(origin);
  const authorization = new URL(url);
  assert.equal(authorization.origin + authorization.pathname, 'https://auth.openai.com/api/accounts/authorize');
  const auth = authorization.searchParams;
  assert.equal(auth.get('agent_name_hint'), '개인 작업실');
  assert.equal(auth.get('client_id'), 'dynamic_agent_client');
  assert.equal(auth.get('redirect_uri'), origin + '/auth/callback');
  const callback = new URL(auth.get('redirect_uri'));
  callback.search = new URLSearchParams({ client_id: clientId, code: 'test-code', state: auth.get('state') });

  const counts = { refresh: 0, models: 0, responses: 0, revoke: 0 };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    switch (url) {
      case 'https://auth.openai.com/.well-known/jwks.json':
        return Response.json({ keys: [jwk] });
      case 'https://auth.openai.com/api/accounts/oauth/token': {
        const form = options.body;
        assert.equal(form.get('client_id'), clientId);
        assert.equal(form.get('resource'), 'https://api.openai.com/v1');
        if (form.get('grant_type') === 'refresh_token') {
          counts.refresh++;
          assert.equal(form.get('refresh_token'), 'test-refresh');
          return Response.json({ token_type: 'Bearer', access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 3600 });
        }
        assert.equal(form.get('grant_type'), 'authorization_code');
        assert.equal(form.get('redirect_uri'), auth.get('redirect_uri'));
        assert.equal(auth.get('code_challenge_method'), 'S256');
        assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), auth.get('code_challenge'));
        return Response.json({ id_token: idToken(auth, invalidNonce), token_type: 'Bearer',
          access_token: 'initial-access', refresh_token: 'test-refresh', expires_in: 10, scope: granted });
      }
      case 'https://api.openai.com/v1/models':
        counts.models++;
        assert.equal(options.headers.Authorization, 'Bearer rotated-access');
        return Response.json({ models: [{ visibility: 'hide', slug: 'private' }, { visibility: 'list', slug: 'fixture-model' }] });
      case 'https://api.openai.com/v1/responses': {
        counts.responses++;
        assert.equal(options.headers.Authorization, 'Bearer rotated-access');
        const request = JSON.parse(options.body);
        assert.deepEqual(Object.keys(request).sort(), ['input', 'instructions', 'model', 'store', 'stream']);
        assert.equal(request.model, 'fixture-model');
        assert.equal(request.store, false);
        assert.equal(request.stream, true);
        assert.equal(request.input[0].role, 'user');
        assert.match(request.instructions, /JSON/);
        const events = [
          { type: 'response.output_text.delta', delta: JSON.stringify(answer) },
          streamFailure ? { type: 'response.failed', response: { error: { code: streamFailure } } }
            : { type: 'response.completed', response: { status: 'completed' } },
        ];
        return new Response(events.map(value => 'data: ' + JSON.stringify(value) + '\r\n\r\n').join(''));
      }
      case 'https://auth.openai.com/api/accounts/oauth/revoke':
        counts.revoke++;
        assert.equal(options.body.get('token'), 'rotated-refresh');
        return new Response(null, { status: 200 });
      default:
        throw new Error('Unexpected fixture endpoint ' + url);
    }
  });
  return { callback, counts, storage };
}

const run = () => planTask({ provider: 'chatgpt', request: '내일 13~14시 회의', preferences: '', today: '2026-12-02' });

test('local OAuth returns a renderable Korean calendar result, rotates one token, and disconnects', async t => {
  const { callback, counts, storage } = await fixture(t);
  const wrong = new URL(callback);
  wrong.searchParams.set('state', 'wrong-state');
  await assert.rejects(() => finishLogin(wrong), /로그인 요청/);
  assert.deepEqual(await finishLogin(callback), { enabled: true });
  assert.equal((await chatgptProvider()).available, true);
  if (process.platform !== 'win32') assert.equal((await stat(join(storage, 'chatgpt.sqlite'))).mode & 0o777, 0o600);
  assert.deepEqual(await Promise.all([run(), run()]), [answer, answer]);
  assert.equal((await disconnect()).revoked, true);
  assert.equal((await chatgptProvider()).available, false);
  assert.deepEqual(counts, { refresh: 1, models: 2, responses: 2, revoke: 1 });
  const next = new URL((await startLogin(origin)).url).searchParams;
  assert.equal(next.get('client_id'), clientId);
  assert.equal(next.has('agent_name_hint'), false);
});

test('verified identity without plan permission cannot start inference', async t => {
  const { callback, counts } = await fixture(t, { granted: 'openid profile email' });
  assert.deepEqual(await finishLogin(callback), { enabled: false });
  await assert.rejects(run, /승인/);
  assert.equal(counts.models + counts.responses, 0);
});

test('rejects even a signed ID token with the wrong nonce', async t => {
  const { callback } = await fixture(t, { invalidNonce: 'other-login' });
  await assert.rejects(() => finishLogin(callback), /서명/);
  assert.equal((await chatgptProvider()).connected, false);
});

test('a streamed quota error discards partial output', async t => {
  const { callback } = await fixture(t, { streamFailure: 'subscription_sharing_usage_limit_exceeded' });
  await finishLogin(callback);
  await assert.rejects(run, /사용 한도/);
});
