import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { get as httpGet } from 'node:http';
import test from 'node:test';
import { createAuthServer } from './server.mjs';

const origin = 'https://auth.example.test';
const clientId = 'Iv1.fixtureclient';
const clientSecret = 'synthetic-server-secret';

async function fixture(t, upstream) {
  const server = createAuthServer({ origin, clientId, clientSecret }, upstream);
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, payload) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const get = (path) => fetch(`${base}${path}`, { redirect: 'manual' });
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const start = await post('/oauth/github/start', { port: 45001, challenge });
  assert.equal(start.status, 200);
  const authorization = await start.json();
  assert.deepEqual(Object.keys(authorization).sort(), ['clientId', 'state']);
  assert.equal(authorization.clientId, clientId);
  return { get, post, verifier, state: authorization.state };
}

test('GitHub 回调只发往发起登录的本机，服务端独立完成授权交换', async (t) => {
  const upstream = t.mock.fn(async (url, options) => {
    assert.equal(url, 'https://github.com/login/oauth/access_token');
    assert.equal(options.redirect, 'error');
    assert.equal(options.body.get('client_secret'), clientSecret);
    assert.equal(options.body.get('redirect_uri'), `${origin}/oauth/github/callback`);
    assert.equal(options.body.get('code'), 'synthetic_code');
    return Response.json({ access_token: 'ghu_fixture', expires_in: 28_800, refresh_token: 'ghr_fixture' });
  });
  const { get, post, state, verifier } = await fixture(t, upstream);
  const callback = await get(`/oauth/github/callback?code=synthetic_code&state=${state}`);
  assert.equal(callback.status, 303);
  assert.equal(callback.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(callback.headers.get('location'), `http://127.0.0.1:45001/oauth/review-studio?state=${state}&code=synthetic_code`);
  assert.equal(upstream.mock.callCount(), 0);
  const exchange = await post('/oauth/github/exchange', { state, verifier, code: 'synthetic_code' });
  assert.equal(exchange.status, 200);
  assert.equal(exchange.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await exchange.json(), { token: 'ghu_fixture', expiresIn: 28_800 });
});

test('无效、过期状态或错误 PKCE 不转发或请求 GitHub；拒绝授权不携带授权码', async (t) => {
  const upstream = t.mock.fn(async () => Response.json({}));
  const { get, post, state, verifier } = await fixture(t, upstream);
  const denied = await get(`/oauth/github/callback?error=access_denied&state=${state}`);
  assert.equal(denied.status, 303);
  assert.equal(denied.headers.get('location'), `http://127.0.0.1:45001/oauth/review-studio?state=${state}&error=access_denied`);
  const providerError = await get(`/oauth/github/callback?error=server_error&error_description=upstream-diagnostics&state=${state}`);
  assert.equal(providerError.headers.get('location'), `http://127.0.0.1:45001/oauth/review-studio?state=${state}&error=authorization_failed`);
  const invalid = await get(`/oauth/github/callback?state=x${state}&code=synthetic_code`);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.headers.get('location'), null);
  const invalidProof = await post('/oauth/github/exchange', { state, verifier: 'a'.repeat(43), code: 'synthetic_code' });
  assert.equal(invalidProof.status, 400);
  const t0 = Date.now();
  t.mock.method(Date, 'now', () => t0 + 6 * 60_000);
  const expired = await post('/oauth/github/exchange', { state, verifier, code: 'synthetic_code' });
  assert.equal(expired.status, 400);
  assert.equal(upstream.mock.callCount(), 0);
});

test('本机联调只接受固定端口的回环 HTTP，拒绝其他主机名的请求', async (t) => {
  assert.throws(() => createAuthServer({ origin: 'http://auth.example.test:47836', clientId, clientSecret }), /HTTPS origin/);
  assert.throws(() => createAuthServer({ origin: 'http://127.0.0.1', clientId, clientSecret }), /explicit/);
  const localOrigin = 'http://127.0.0.1:47836';
  const server = createAuthServer({ origin: localOrigin, clientId, clientSecret });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const health = `http://127.0.0.1:${server.address().port}/healthz`;
  const rejected = await fetch(health);
  assert.equal(rejected.status, 400);
  const accepted = await new Promise((resolve, reject) => {
    httpGet(health, { headers: { Host: '127.0.0.1:47836', Connection: 'close' } }, (response) => {
      response.setEncoding('utf8');
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, text }));
      response.on('error', reject);
    }).on('error', reject);
  });
  assert.equal(accepted.status, 200);
  assert.deepEqual(JSON.parse(accepted.text), { service: 'review-studio-auth', status: 'ok' });
});
