import test from 'node:test';
import assert from 'node:assert/strict';
import { CopilotClient } from '@microsoft/copilot-sdk';
import { CopilotAccount, errorMessage } from './copilot.ts';

test('启动未完成就断开，不读取账号，也不让迟到结果重新连接', async (t) => {
  t.mock.method(CopilotClient.prototype, 'start', async () => {});
  t.mock.method(CopilotClient.prototype, 'stop', async () => {});
  const auth = t.mock.method(CopilotClient.prototype, 'getAuthStatus', async () => ({
    isAuthenticated: true, login: 'fixture-user', host: 'https://github.com',
  }));
  const account = new CopilotAccount(() => {});
  const pending = account.connect();
  await account.disconnect();
  await assert.rejects(pending, /连接已失效/);
  assert.equal(auth.mock.callCount(), 0);
  assert.equal(account.snapshot().phase, 'disconnected');
});

test('模型目录返回前断开，不把旧身份和模型推回界面', async (t) => {
  t.mock.method(CopilotClient.prototype, 'start', async () => {});
  t.mock.method(CopilotClient.prototype, 'stop', async () => {});
  t.mock.method(CopilotClient.prototype, 'getAuthStatus', async () => ({
    isAuthenticated: true, login: 'fixture-user', host: 'https://github.com',
  }));
  const account = new CopilotAccount(() => {});
  t.mock.method(CopilotClient.prototype, 'listModels', async () => {
    await account.disconnect();
    return [{ id: 'old-model', name: 'Old model' }];
  });
  await assert.rejects(account.connect(), /连接已失效/);
  assert.equal(account.snapshot().login, null);
  assert.deepEqual(account.snapshot().models, []);
  assert.equal(account.snapshot().phase, 'disconnected');
});

test('认证错误保留原因但移除 GitHub 凭据值', () => {
  const message = errorMessage(new Error('Forbidden: ghu_fixture ghs_fixture github_pat_fixture'));
  assert.match(message, /Forbidden/);
  assert.doesNotMatch(message, /fixture/);
});
