import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PreferenceStore } from './preferences.ts';
import { parseRequest, parseDesktopState, defaultPreferences } from './contracts.ts';

test('模型与仓库规则独立保存，重新加载保留选择且不存认证凭据', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'review-studio-preferences-'));
  try {
    const path = join(directory, 'preferences.json'), store = new PreferenceStore(path);
    await store.load();
    await Promise.all([
      store.setModel('model-from-service'),
      store.savePolicy(['correctness', 'reliability'], { 'demo/billing': '金额使用整数分；扣费必须幂等。' }),
    ]);
    const restored = await new PreferenceStore(path).load();
    assert.equal(restored.selectedModel, 'model-from-service');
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

test('桌面请求拒绝未知操作、凭据写入和危险规则键', () => {
  assert.throws(() => parseRequest({ kind: 'save-token', token: 'fake' }), /请求类型/);
  assert.throws(() => parseRequest({ kind: 'select-model', model: 123 }), /请求类型/);
  assert.throws(() => parseRequest({ kind: 'save-policy', enabledChecks: ['unknown'], repositoryInstructions: {} }), /检查项未知/);
  assert.throws(() => parseRequest({ kind: 'save-policy', enabledChecks: [], repositoryInstructions: JSON.parse('{"__proto__":"invalid"}') }), /仓库规则/);
});

test('桌面状态只传递身份元数据，拒绝无效模型，不传递原始凭据', () => {
  const input = {
    account: { phase: 'connected', login: 'fixture-user', host: 'https://github.com', authType: 'user', prompt: null, message: null,
      models: [{ id: 'model-id', name: 'Model', enabled: true, provider: 'Copilot', notices: [] }], token: 'must-not-cross-bridge' },
    preferences: defaultPreferences(),
  };
  const result = parseDesktopState(input);
  assert.equal(result.account.login, 'fixture-user');
  assert.doesNotMatch(JSON.stringify(result), /must-not-cross-bridge|token/);
  assert.throws(() => parseDesktopState({ ...input, account: { ...input.account, models: [{ id: 123 }] } }), /模型目录/);
});
