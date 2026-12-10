import test from 'node:test';
import assert from 'node:assert/strict';
import { readGhAccount } from './repositoryAccount.ts';

test('只使用指定 gh 账号核对 /user，不切换账号或继承宿主令牌', async (t) => {
  const previous = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'fixture-host-token';
  t.after(() => {
    if (previous === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previous;
  });
  const calls: string[][] = [];
  const login = await readGhAccount('repo-reader', undefined, async (args, env) => {
    calls.push(args);
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.GH_PROMPT_DISABLED, '1');
    if (args[0] === 'auth') {
      assert.equal(env.GH_TOKEN, undefined);
      return 'fixture-repository-token\n';
    }
    assert.equal(env.GH_TOKEN, 'fixture-repository-token');
    return 'Repo-Reader\n';
  });
  assert.deepEqual(calls, [
    ['auth', 'token', '--hostname', 'github.com', '--no-refresh', '--user', 'repo-reader'],
    ['api', 'user', '--method', 'GET', '--hostname', 'github.com', '--jq', '.login'],
  ]);
  assert.deepEqual(login, { login: 'Repo-Reader', token: 'fixture-repository-token' });
});

test('留空时取 gh 当前账号，指定账号不匹配时明确拒绝', async () => {
  const command = async (args: string[]) => {
    if (args[0] === 'auth') {
      assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com', '--no-refresh']);
      return 'fixture-repository-token';
    }
    return 'active-gh-account';
  };
  assert.equal((await readGhAccount(null, undefined, command)).login, 'active-gh-account');
  await assert.rejects(readGhAccount('different-account', undefined, async (args) =>
    args[0] === 'auth' ? 'fixture-repository-token' : 'active-gh-account'), /与指定账号不同/);
});

test('凭据或 API 错误有明确提示，不暴露 gh 输出里的令牌', async () => {
  let requests = 0;
  await assert.rejects(readGhAccount(null, undefined, async () => {
    requests++;
    throw Object.assign(new Error('secret-from-gh'), { stderr: 'secret-from-gh' });
  }), /gh auth login/);
  assert.equal(requests, 1);
  await assert.rejects(readGhAccount(null, undefined, async (args) => {
    if (args[0] === 'auth') return 'fixture-repository-token';
    throw Object.assign(new Error('fixture-repository-token'), { stderr: 'HTTP 401 fixture-repository-token' });
  }), (error) => error instanceof Error && /GitHub 拒绝现有/.test(error.message) && !error.message.includes('fixture-repository-token'));
});
