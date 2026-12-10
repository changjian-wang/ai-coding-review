import { execFile } from 'node:child_process';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { isGithubLogin, isRecord } from './contracts.ts';
import { GithubAuthorizationExpired } from './githubLogin.ts';
import { findPathExecutable } from './pathExecutable.ts';

type GhCommand = (args: string[], env: NodeJS.ProcessEnv) => Promise<string>;
const exec = promisify(execFile);
const host = 'github.com';
const loginHint = '请先在终端运行 gh auth login --hostname github.com --web，再重试。';

async function localGh(signal?: AbortSignal): Promise<GhCommand> {
  const executable = await findPathExecutable('gh');
  if (!executable) throw new Error('找不到 GitHub CLI（gh）。请安装并加入 PATH 后重试。');
  return async (args, env) => (await exec(executable, args, {
    cwd: dirname(executable), env, ...(signal ? { signal } : {}), windowsHide: true, timeout: 15_000, maxBuffer: 16_384, encoding: 'utf8',
  })).stdout;
}

function verificationError(error: unknown, fallback: string): Error {
  const detail = isRecord(error) && typeof error.stderr === 'string' ? error.stderr : '';
  if (/unknown flag: --no-refresh/.test(detail)) return new Error('本机 gh 版本过旧，无法在不刷新凭据的情况下验证。请更新 GitHub CLI 后重试。');
  if (isRecord(error) && error.killed === true) return new Error('GitHub CLI 验证超时，请重试。');
  if (/HTTP 401\b/.test(detail)) return new GithubAuthorizationExpired(`GitHub 拒绝现有 gh 凭据。${loginHint}`);
  if (/HTTP 403\b/.test(detail)) return new Error('GitHub 拒绝身份验证。请检查账号授权或组织策略后重试。');
  return new Error(fallback);
}

export async function readGhAccount(expectedLogin: string | null, signal?: AbortSignal, command?: GhCommand): Promise<{ login: string; token: string }> {
  if (expectedLogin !== null && !isGithubLogin(expectedLogin)) throw new Error('请输入 GitHub 用户名，不要填写邮箱、网址或令牌。');
  const gh = command ?? await localGh(signal);
  signal?.throwIfAborted();
  // Use saved gh credentials, not tokens inherited from the desktop host.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GH_DEBUG|GH_FORCE_TTY|GH_HOST|GH_REPO)$/i.test(key)));
  Object.assign(env, { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1' });
  const subject = expectedLogin ? `指定账号 @${expectedLogin}` : '当前账号';
  let token: string;
  try {
    token = (await gh(['auth', 'token', '--hostname', host, '--no-refresh', ...(expectedLogin ? ['--user', expectedLogin] : [])], env)).trim();
  } catch (error) {
    signal?.throwIfAborted();
    throw verificationError(error, `无法读取本机 gh 中${subject}的凭据。${loginHint}`);
  }
  signal?.throwIfAborted();
  if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new Error(`本机 gh 未提供可用凭据。${loginHint}`);

  let login: string;
  try {
    login = (await gh(['api', 'user', '--method', 'GET', '--hostname', host, '--jq', '.login'], { ...env, GH_TOKEN: token })).trim();
  } catch (error) {
    signal?.throwIfAborted();
    throw verificationError(error, '无法连接 GitHub 或核对身份。请检查网络和本机 gh 登录后重试。');
  }
  signal?.throwIfAborted();
  if (!isGithubLogin(login)) throw new Error('GitHub 没有返回可识别的用户名，未通过身份验证。');
  if (expectedLogin && expectedLogin.toLowerCase() !== login.toLowerCase()) {
    throw new Error('本机 gh 凭据与指定账号不同，未切换登录。');
  }
  return { login, token };
}
