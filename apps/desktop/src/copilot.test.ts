import test from 'node:test';
import assert from 'node:assert/strict';
import { CopilotClient } from '@microsoft/copilot-sdk';
import { CopilotAccount, errorMessage } from './copilot.ts';

const identity = { method: 'gh', login: 'fixture-user', token: 'gho_fixture_user' } as const;

test('启动未完成就断开，不读取账号，也不让迟到结果重新连接', async (t) => {
  const account = new CopilotAccount(() => {});
  t.mock.method(CopilotClient.prototype, 'start', async () => { await account.disconnect(); });
  t.mock.method(CopilotClient.prototype, 'stop', async () => []);
  const auth = t.mock.method(CopilotClient.prototype, 'getAuthStatus', async () => ({
    isAuthenticated: true, login: 'fixture-user', host: 'https://github.com',
  }));
  await assert.rejects(account.connect(identity), /连接已失效/);
  assert.equal(auth.mock.callCount(), 0);
  assert.equal(account.snapshot().phase, 'disconnected');
});

test('模型目录返回前断开，不把旧身份和模型推回界面', async (t) => {
  t.mock.method(CopilotClient.prototype, 'start', async () => {});
  t.mock.method(CopilotClient.prototype, 'stop', async () => []);
  t.mock.method(CopilotClient.prototype, 'getAuthStatus', async () => ({
    isAuthenticated: true, login: 'fixture-user', host: 'https://github.com',
  }));
  const account = new CopilotAccount(() => {});
  t.mock.method(CopilotClient.prototype, 'listModels', async () => {
    await account.disconnect();
    return [{ id: 'old-model', name: 'Old model' }];
  });
  await assert.rejects(account.connect(identity), /连接已失效/);
  assert.equal(account.snapshot().login, null);
  assert.deepEqual(account.snapshot().models, []);
  assert.equal(account.snapshot().phase, 'disconnected');
});

test('只用明确授权的 GitHub 凭据，SDK 无用户名时仍绑定已核对的身份', async (t) => {
  t.mock.method(CopilotClient.prototype, 'start', async () => {});
  t.mock.method(CopilotClient.prototype, 'getAuthStatus', async () => ({ isAuthenticated: true }));
  t.mock.method(CopilotClient.prototype, 'listModels', async () => [{ id: 'model-a', name: 'Model A' }]);
  const account = new CopilotAccount(() => {}, (options) => {
    assert.deepEqual(options.github, { token: identity.token, useLoggedInUser: false });
    return new CopilotClient(options);
  });
  await account.connect(identity);
  assert.equal(account.snapshot().login, identity.login);
  assert.equal(account.snapshot().models[0]?.id, 'model-a');
  assert.doesNotMatch(JSON.stringify(account.snapshot()), /gho_fixture_user/);
});

test('SDK 如果返回旧账号或其他站点，不读模型、不回退', async (t) => {
  t.mock.method(CopilotClient.prototype, 'start', async () => {});
  t.mock.method(CopilotClient.prototype, 'stop', async () => []);
  const auth = t.mock.method(CopilotClient.prototype, 'getAuthStatus', async () => ({
    isAuthenticated: true, login: 'previous-user', host: 'https://github.com',
  }));
  const models = t.mock.method(CopilotClient.prototype, 'listModels', async () => []);
  const account = new CopilotAccount(() => {});
  await assert.rejects(account.connect(identity), /身份与授权账号不符/);
  auth.mock.mockImplementation(async () => ({ isAuthenticated: true, login: identity.login, host: 'https://other.example' }));
  await assert.rejects(account.connect(identity), /身份与授权账号不符/);
  assert.equal(models.mock.callCount(), 0);
  assert.equal(account.snapshot().phase, 'error');
  assert.equal(account.snapshot().login, null);
});

test('认证错误保留原因但移除 GitHub 凭据值', () => {
  const message = errorMessage(new Error('Forbidden: ghu_fixture ghs_fixture ghr_fixture github_pat_fixture'));
  assert.match(message, /Forbidden/);
  assert.doesNotMatch(message, /fixture/);
});
