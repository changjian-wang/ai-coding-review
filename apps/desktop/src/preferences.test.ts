import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PreferenceStore } from './preferences.ts';
import { parseRequest, parseDesktopState, defaultPreferences } from './contracts.ts';

test('仓库规则可保存并重新加载，本机偏好不存认证凭据', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'review-studio-preferences-'));
  try {
    const path = join(directory, 'preferences.json'), store = new PreferenceStore(path);
    await store.load();
    await store.savePolicy(['correctness', 'reliability'], { 'demo/billing': '金额使用整数分；扣费必须幂等。' });
    const restored = await new PreferenceStore(path).load();
    assert.deepEqual(restored.reviewPolicy.enabledChecks, ['correctness', 'reliability']);
    assert.equal(restored.reviewPolicy.repositoryInstructions['demo/billing'], '金额使用整数分；扣费必须幂等。');
    assert.equal(restored.reviewPolicy.revision, 2);
    assert.doesNotMatch(await readFile(path, 'utf8'), /token|password|login|credential/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('损坏或无效配置不静默重置，保存失败不覆盖已有规范', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'review-studio-preferences-'));
  try {
    const path = join(directory, 'preferences.json'), store = new PreferenceStore(path);
    await store.load();
    const before = await readFile(path, 'utf8');
    await assert.rejects(store.savePolicy(['correctness', 'correctness'], {}), /重复/);
    assert.equal(await readFile(path, 'utf8'), before);
    await writeFile(path, '{broken', 'utf8');
    await assert.rejects(new PreferenceStore(path).load(), SyntaxError);
    assert.equal(await readFile(path, 'utf8'), '{broken');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('旧的用户名和独立模式不再被解释为登录，保存规范时保留旧模型字段以兼容旧版', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'review-studio-preferences-'));
  try {
    const path = join(directory, 'preferences.json'), store = new PreferenceStore(path);
    const legacy = { ...defaultPreferences(), selectedModel: 'original-model' };
    await writeFile(path, JSON.stringify({ ...legacy, accounts: { repositoryLogin: 'old-reader', copilotMode: 'independent' } }));
    assert.deepEqual(await store.load(), legacy);
    await store.savePolicy(['correctness'], {});
    const restored = await new PreferenceStore(path).load();
    assert.equal(restored.selectedModel, 'original-model');
    assert.deepEqual(restored.reviewPolicy, { revision: 2, enabledChecks: ['correctness'], repositoryInstructions: {} });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('桌面请求拒绝未知操作、凭据写入和危险规则键', () => {
  assert.throws(() => parseRequest({ kind: 'save-token', token: 'fake' }), /请求类型/);
  assert.throws(() => parseRequest({ kind: 'save-github-client-id', clientId: 'Iv1.fixtureclient' }), /请求类型/);
  assert.throws(() => parseRequest({ kind: 'select-model', model: 'legacy-default' }), /请求类型/);
  assert.throws(() => parseRequest({ kind: 'save-policy', enabledChecks: ['unknown'], repositoryInstructions: {} }), /检查项未知/);
  assert.throws(() => parseRequest({ kind: 'save-policy', enabledChecks: [], repositoryInstructions: JSON.parse('{"__proto__":"invalid"}') }), /仓库规则/);
  const request = { kind: 'start-login', method: 'gh', target: 'github', login: '  repo-user_example  ', token: 'ignored' };
  assert.deepEqual(parseRequest(request), { kind: 'start-login', method: 'gh', target: 'github', login: 'repo-user_example' });
  assert.throws(() => parseRequest({ ...request, login: '--hostname' }), /用户名/);
  assert.throws(() => parseRequest({ ...request, login: 'ghp_fixture' }), /令牌/);
  assert.throws(() => parseRequest({ ...request, method: 'token' }), /请求类型/);
  assert.deepEqual(parseRequest({ ...request, method: 'browser', url: 'https://other.example' }), {
    kind: 'start-login', method: 'browser', target: 'github', login: null,
  });
  assert.deepEqual(parseRequest({ ...request, method: 'gcm' }), { kind: 'start-login', method: 'gcm', target: 'github', login: null });
});

test('桌面状态只传递身份元数据，拒绝无效模型，不传递原始凭据', () => {
  const input = {
    account: { phase: 'connected', login: 'fixture-user', host: 'https://github.com', authType: 'user', message: null,
      models: [{ id: 'model-id', name: 'Model', enabled: true, provider: 'Copilot', notices: [] }], token: 'must-not-cross-bridge' },
    login: { github: 'fixture-user', copilotOverride: null, browserAvailable: true, gcmAvailable: true, restoring: false,
      pending: { target: 'copilot', method: 'browser', browserReady: true, browserUrl: 'hidden-authorization-url', saving: false, message: null }, error: null },
    preferences: defaultPreferences(),
  };
  const result = parseDesktopState(input);
  assert.equal(result.account.login, 'fixture-user');
  assert.equal(result.login.pending?.browserReady, true);
  assert.doesNotMatch(JSON.stringify(result), /must-not-cross-bridge|hidden-authorization-url|token/);
  const cancelled = { target: 'github', message: '已取消登录，未切换账号。', cancelled: true };
  assert.deepEqual(parseDesktopState({ ...input, login: { ...input.login, error: cancelled } }).login.error, cancelled);
  assert.throws(() => parseDesktopState({ ...input, login: { ...input.login, github: null } }), /与当前授权账号不符/);
  assert.throws(() => parseDesktopState({ ...input, account: { ...input.account, models: [{ id: 123 }] } }), /模型目录/);
});

test('IPC 拒绝把其他账号的模型目录当作当前 GitHub 授权，只接受明确的独立账号', () => {
  const account = { phase: 'connected', login: 'model-user', host: 'https://github.com/', authType: 'user', message: null, models: [] };
  const login = { github: 'repo-user', copilotOverride: null, browserAvailable: false, gcmAvailable: false, restoring: false, pending: null, error: null };
  const state = { account, login, preferences: defaultPreferences() };
  assert.throws(() => parseDesktopState(state), /与当前授权账号不符/);
  assert.throws(() => parseDesktopState({ ...state, account: { ...account, login: 'repo-user', host: 'https://other.example' } }), /与当前授权账号不符/);
  assert.equal(parseDesktopState({ ...state, account: { ...account, login: 'Repo-User' } }).login.github, 'repo-user');
  const independent = parseDesktopState({ ...state, login: { ...login, copilotOverride: 'model-user' } });
  assert.equal(independent.account.login, 'model-user');
  assert.equal(independent.login.github, 'repo-user');
});
