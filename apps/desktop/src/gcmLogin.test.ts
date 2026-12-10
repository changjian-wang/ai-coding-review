import assert from 'node:assert/strict';
import test from 'node:test';
import { signInWithGcm } from './gcmLogin.ts';

const token = 'gho_fixture';
const credential = `protocol=https\r\nhost=github.com\r\nusername=example-user\r\npassword=${token}\r\n\r\n`;

test('GCM 登录只读取 GitHub 身份，并返回核对过的同一 OAuth 凭据', async (t) => {
  const helper = 'git-credential-manager.exe';
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.github.com/user');
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('Authorization'), `Bearer ${token}`);
    return Response.json({ login: 'Example-User' });
  });
  const result = await signInWithGcm(helper, new AbortController().signal, async (path, args, input, signal) => {
    assert.equal(path, helper);
    assert.deepEqual(args, ['get', '--no-ui']);
    assert.equal(input, 'protocol=https\nhost=github.com\n\n');
    assert.equal(signal.aborted, false);
    return credential;
  });
  assert.deepEqual(result, { method: 'gcm', login: 'Example-User', token });
  assert.equal(fetch.mock.callCount(), 1);
});

test('GCM 拒绝不匹配的账号、无效凭据和取消后的迟到响应', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ login: 'another-user' }));
  const helper = 'git-credential-manager.exe';
  await assert.rejects(signInWithGcm(helper, new AbortController().signal, async () => credential), /账号和 GitHub 核对结果不同/);
  await assert.rejects(signInWithGcm(helper, new AbortController().signal, async () => `${credential}password=duplicate\n`), /可验证的 GitHub OAuth 凭据/);
  await assert.rejects(signInWithGcm(helper, new AbortController().signal, async () => credential.replace(token, 'invalid')), /可验证的 GitHub OAuth 凭据/);
  const controller = new AbortController();
  await assert.rejects(signInWithGcm(helper, controller.signal, async () => { controller.abort(); return credential; }), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 1);
});
