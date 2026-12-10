import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as drain } from 'node:timers/promises';
import { GithubAccounts } from './githubAccounts.ts';
import { GithubAuthorizationExpired, GithubLoginStore, signInWithBrowser } from './githubLogin.ts';
import type { GithubCredential, SavedGithubLogins } from './githubLogin.ts';

const authOrigin = 'https://auth.example.test';
const clientId = 'Iv1.fixtureclient';
const state = `${'a'.repeat(50)}.${'b'.repeat(43)}`;

test('浏览器直接打开 GitHub，自动接收本机回调，只交换匹配状态和 PKCE 的授权', async (t) => {
  const localFetch = globalThis.fetch;
  const origin = 'http://127.0.0.1:47836';
  let port = 0, challenge = '';
  const requests = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'error');
    if (url === `${origin}/oauth/github/start`) {
      ({ port, challenge } = JSON.parse(String(init.body)));
      return Response.json({ state, clientId });
    }
    if (url === `${origin}/oauth/github/exchange`) {
      const request = JSON.parse(String(init.body));
      assert.equal(request.code, 'browser_code');
      assert.equal(request.state, state);
      assert.equal(createHash('sha256').update(request.verifier).digest('base64url'), challenge);
      assert.deepEqual(Object.keys(request).sort(), ['code', 'state', 'verifier']);
      return Response.json({ token: 'ghu_fixture_a', expiresIn: 28_800 });
    }
    assert.equal(url, 'https://api.github.com/user');
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer ghu_fixture_a');
    return Response.json({ login: 'verified-user' });
  });
  const credential = await signInWithBrowser(origin, async (url) => {
    const parsed = new URL(url);
    assert.equal(`${parsed.origin}${parsed.pathname}`, 'https://github.com/login/oauth/authorize');
    assert.equal(parsed.searchParams.get('prompt'), 'select_account');
    assert.equal(parsed.searchParams.get('redirect_uri'), `${origin}/oauth/github/callback`);
    assert.equal(parsed.searchParams.get('code_challenge'), challenge);
    assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(parsed.searchParams.get('client_secret'), null);
    const callback = `http://127.0.0.1:${port}/oauth/review-studio`;
    const unexpected = await localFetch(`${callback}?state=unexpected&code=ignore`);
    assert.equal(unexpected.status, 400);
    await unexpected.text();
    assert.equal(requests.mock.callCount(), 1);
    const approved = await localFetch(`${callback}?state=${state}&code=browser_code`);
    assert.equal(approved.status, 200);
    assert.match(await approved.text(), /已收到 GitHub 授权/);
  }, new AbortController().signal);
  assert.equal(credential.login, 'verified-user');
  assert.equal(credential.token, 'ghu_fixture_a');
  assert.equal(requests.mock.callCount(), 3);
});

test('不向非回环 HTTP 授权服务发请求，也不打开登录页', async () => {
  const open = async () => { assert.fail('unexpected browser launch'); };
  await assert.rejects(signInWithBrowser('http://auth.example.test:47836', open, new AbortController().signal), /必须使用 HTTPS/);
});

test('浏览器拒绝或桌面取消时不交换授权，关闭本机监听', async (t) => {
  const localFetch = globalThis.fetch;
  let callback = '';
  const requests = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, `${authOrigin}/oauth/github/start`);
    const { port } = JSON.parse(String(init.body));
    callback = `http://127.0.0.1:${port}/oauth/review-studio?state=${state}`;
    return Response.json({ state, clientId });
  });
  await assert.rejects(signInWithBrowser(authOrigin, async () => {
    const response = await localFetch(`${callback}&error=access_denied`);
    assert.match(await response.text(), /未完成授权/);
  }, new AbortController().signal), /授权未获同意/);
  const controller = new AbortController();
  await assert.rejects(signInWithBrowser(authOrigin, () => {
    controller.abort();
    return new Promise(() => {});
  }, controller.signal), { name: 'AbortError' });
  await assert.rejects(localFetch(`${callback}&code=late`), /fetch failed/);
  assert.equal(requests.mock.callCount(), 2);
});

function accountsFixture(start: SavedGithubLogins = { github: null, copilot: null }) {
  let saved = start;
  const connected: GithubCredential[] = [], ghReads: (string | null)[] = [];
  const accounts = new GithubAccounts({
    authOrigin: null, changed() {},
    store: { async load() { return saved; }, async save(value) { saved = structuredClone(value); } },
    copilot: { async connect(credential) { connected.push(credential); }, async disconnect() {} },
    async openBrowser() { assert.fail('unexpected browser launch'); },
    async readGh(login) {
      ghReads.push(login);
      const selected = login ?? 'gh-current';
      return { login: selected, token: `gho_fixture_${selected.replaceAll('-', '_')}` };
    },
  });
  return { accounts, connected, ghReads, saved: () => saved };
}

test('已部署时可重开浏览器；授权 URL 和状态不进入桌面桥', async (t) => {
  const requests = t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, `${authOrigin}/oauth/github/start`);
    return Response.json({ state, clientId });
  });
  let firstOpen!: () => void;
  const opened = new Promise<void>((resolve) => { firstOpen = resolve; });
  const launches: string[] = [];
  const accounts = new GithubAccounts({
    authOrigin, changed() {},
    store: { async load() { return { github: null, copilot: null }; }, async save() { assert.fail('unexpected login'); } },
    copilot: { async connect() { assert.fail('unexpected Copilot connection'); }, async disconnect() {} },
    async openBrowser(url) { launches.push(url); firstOpen(); },
  });
  t.after(() => accounts.close());
  await accounts.restore();
  assert.equal(accounts.snapshot().browserAvailable, true);
  assert.equal(requests.mock.callCount(), 0);
  accounts.begin('github', 'browser', null);
  await opened;
  assert.deepEqual(accounts.snapshot().pending, {
    target: 'github', method: 'browser', browserReady: true, saving: false, message: null,
  });
  await accounts.reopen();
  assert.equal(launches.length, 2);
  assert.equal(launches[0], launches[1]);
  assert.equal(requests.mock.callCount(), 1);
  accounts.cancel();
});

test('先登录 GitHub A，才可显式切换 Copilot B；恢复跟随后使用 A，退出不保留 B', async (t) => {
  const { accounts, connected, ghReads, saved } = accountsFixture();
  t.after(() => accounts.close());
  await accounts.restore();
  assert.throws(() => accounts.begin('copilot', 'gh', 'model-user'), /先登录 GitHub/);
  assert.throws(() => accounts.begin('github', 'browser', null), /尚未接入/);
  assert.equal(connected.length, 0);
  accounts.begin('github', 'gh', 'repo-user');
  await drain();
  assert.equal(accounts.snapshot().github, 'repo-user');
  assert.equal(accounts.snapshot().copilotOverride, null);
  assert.deepEqual(connected.at(-1), { method: 'gh', login: 'repo-user', token: 'gho_fixture_repo_user' });
  accounts.begin('copilot', 'gh', 'model-user');
  await drain();
  assert.equal(accounts.snapshot().github, 'repo-user');
  assert.equal(accounts.snapshot().copilotOverride, 'model-user');
  assert.equal(connected.at(-1)?.login, 'model-user');
  assert.deepEqual(saved(), { github: { method: 'gh', login: 'repo-user' }, copilot: { method: 'gh', login: 'model-user' } });
  assert.doesNotMatch(JSON.stringify(accounts.snapshot()), /gho_fixture_/);
  await accounts.followGithub();
  assert.equal(accounts.snapshot().copilotOverride, null);
  assert.equal(connected.at(-1)?.login, 'repo-user');
  await accounts.signOut();
  assert.equal(accounts.snapshot().github, null);
  assert.deepEqual(saved(), { github: null, copilot: null });
  assert.deepEqual(ghReads, ['repo-user', 'model-user']);
});

test('重启只恢复指定账号；独立授权过期不会自动回退到主账号', async (t) => {
  const { accounts, connected, ghReads } = accountsFixture({
    github: { method: 'gh', login: 'repo-user' },
    copilot: { method: 'browser', login: 'model-user', token: 'ghu_fixture_expired', expiresAt: Date.now() - 10_000 },
  });
  t.after(() => accounts.close());
  await accounts.restore();
  assert.deepEqual(ghReads, ['repo-user']);
  assert.equal(accounts.snapshot().github, 'repo-user');
  assert.equal(accounts.snapshot().copilotOverride, 'model-user');
  assert.equal(accounts.snapshot().error?.target, 'copilot');
  assert.match(accounts.snapshot().error?.message ?? '', /授权已过期/);
  assert.equal(connected.length, 0);
  await accounts.followGithub();
  assert.equal(connected.at(-1)?.login, 'repo-user');
});

test('取消或保存失败都保留原 GitHub 会话，迟到身份不能启动 Copilot', async (t) => {
  const previous = { github: { method: 'gh', login: 'repo-user' }, copilot: null } as const;
  const connected: string[] = [];
  let release: (value: { login: string; token: string }) => void = () => assert.fail('no pending read');
  const save = t.mock.fn(async () => { throw new Error('模拟：本机保存失败。'); });
  const accounts = new GithubAccounts({
    authOrigin: null, changed() {},
    store: { async load() { return previous; }, save },
    copilot: { async connect(credential) { connected.push(credential.login); }, async disconnect() {} },
    async openBrowser() { assert.fail('unexpected browser launch'); },
    async readGh(login) {
      if (login === 'late-user') return new Promise((resolve) => { release = resolve; });
      return { login: login ?? 'gh-current', token: 'gho_fixture_user' };
    },
  });
  t.after(() => accounts.close());
  await accounts.restore();
  accounts.begin('github', 'gh', 'late-user');
  accounts.cancel();
  release({ login: 'late-user', token: 'gho_fixture_late' });
  await drain();
  assert.equal(save.mock.callCount(), 0);
  assert.equal(accounts.snapshot().github, 'repo-user');
  assert.match(accounts.snapshot().error?.message ?? '', /已取消/);
  assert.equal(accounts.snapshot().error?.cancelled, true);
  accounts.begin('github', 'gh', 'new-user');
  await drain();
  assert.equal(save.mock.callCount(), 1);
  assert.equal(accounts.snapshot().github, 'repo-user');
  assert.match(accounts.snapshot().error?.message ?? '', /保存失败/);
  assert.equal(accounts.snapshot().error?.cancelled, undefined);
  assert.deepEqual(connected, ['repo-user']);
});

test('刷新只重新核对已选择的 gh 身份，凭据失效时退出而不是读取当前 gh 账号', async (t) => {
  const reads: (string | null)[] = [], sdkIdentities: string[] = [];
  const accounts = new GithubAccounts({
    authOrigin: null, changed() {},
    store: { async load() { return { github: { method: 'gh', login: 'repo-user' }, copilot: null }; }, async save() {} },
    copilot: { async connect(credential) { sdkIdentities.push(credential.login); }, async disconnect() {} },
    async openBrowser() { assert.fail('unexpected browser launch'); },
    async readGh(login) {
      reads.push(login);
      if (reads.length > 1) throw new GithubAuthorizationExpired();
      return { login: 'repo-user', token: 'gho_fixture_user' };
    },
  });
  t.after(() => accounts.close());
  await accounts.restore();
  await assert.rejects(accounts.refreshCopilot(), /授权已过期/);
  assert.deepEqual(reads, ['repo-user', 'repo-user']);
  assert.deepEqual(sdkIdentities, ['repo-user']);
  assert.equal(accounts.snapshot().github, null);
});

test('GCM 登录保存后可恢复，Copilot 跟随、独立切换和退出均使用正确的凭据', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'review-studio-gcm-login-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, 'logins.enc');
  const store = new GithubLoginStore(path, (value) => Buffer.from(Buffer.from(value).toString('base64')), (value) => Buffer.from(value.toString(), 'base64').toString());
  const github = { method: 'gcm', login: 'fixture-repo', token: 'gho_fixture_repo' } as const;
  const copilot = { method: 'gcm', login: 'fixture-copilot', token: 'gho_fixture_copilot' } as const;
  const verified = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.github.com/user');
    const authorization = new Headers(init.headers).get('Authorization');
    const identity = [github, copilot].find((item) => authorization === `Bearer ${item.token}`);
    assert.ok(identity);
    return Response.json({ login: identity.login });
  });
  const connected: GithubCredential[] = [];
  const launches = [github, copilot][Symbol.iterator]();
  let focused = 0;
  const deps = {
    authOrigin: null, changed() {}, store,
    copilot: { async connect(credential: GithubCredential) { connected.push(credential); }, async disconnect() {} },
    async openBrowser() { assert.fail('Unexpected hosted browser login'); },
    async signInWithGcm() {
      const next = launches.next();
      if (next.done) assert.fail('Restart unexpectedly opened another authorization flow');
      return next.value;
    },
    onBrowserLogin: () => { focused += 1; },
  };
  let nextConnection: ((value: GithubCredential) => void) | undefined;
  const first = new GithubAccounts({ ...deps, copilot: {
    ...deps.copilot,
    async connect(credential: GithubCredential) { await deps.copilot.connect(credential); nextConnection?.(credential); },
  } });
  t.after(() => first.close());
  await first.restore();
  async function expectConnection(action: () => void, expected: GithubCredential) {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const ready = new Promise<GithubCredential>((resolve, reject) => {
        nextConnection = resolve;
        timeout = setTimeout(() => reject(new Error('Expected account did not connect')), 1000);
      });
      action();
      assert.deepEqual(await ready, expected);
    } finally { nextConnection = undefined; clearTimeout(timeout); }
  }
  await expectConnection(() => first.begin('github', 'gcm', null), github);
  assert.equal(first.snapshot().github, github.login);
  assert.equal(first.snapshot().copilotOverride, null);
  assert.doesNotMatch(await readFile(path, 'utf8'), /gho_fixture/);
  await expectConnection(() => first.begin('copilot', 'gcm', null), copilot);
  assert.equal(first.snapshot().github, github.login);
  assert.equal(first.snapshot().copilotOverride, copilot.login);
  assert.equal(focused, 2);
  assert.doesNotMatch(JSON.stringify(first.snapshot()), /gho_fixture/);
  await first.close();
  const reopened = new GithubAccounts(deps);
  t.after(() => reopened.close());
  await reopened.restore();
  assert.equal(verified.mock.callCount(), 2);
  assert.equal(reopened.snapshot().github, github.login);
  assert.equal(reopened.snapshot().copilotOverride, copilot.login);
  assert.deepEqual(connected.at(-1), copilot);
  await reopened.followGithub();
  assert.deepEqual(connected.at(-1), github);
  await reopened.signOut();
  assert.deepEqual(await store.load(), { github: null, copilot: null });
});
