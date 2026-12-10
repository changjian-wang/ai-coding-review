import { execFile, spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { dirname, isAbsolute, resolve as resolvePath } from 'node:path';
import { promisify } from 'node:util';
import { isGithubLogin, isRecord } from './contracts.ts';
import { getGithubLogin, isGcmOAuthToken } from './githubLogin.ts';
import type { GcmGithubCredential } from './githubLogin.ts';
import { findPathExecutable } from './pathExecutable.ts';

const exec = promisify(execFile);

function gitEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:WINDIR|SYSTEMROOT|COMSPEC|PATH|PATHEXT|TEMP|TMP|USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|LOCALAPPDATA|APPDATA|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432|PROGRAMDATA|USERNAME|USERDOMAIN|SESSIONNAME)$/i.test(key)));
}

export async function findGcmExecutable(): Promise<string | undefined> {
  if (process.platform !== 'win32') return undefined;
  const git = await findPathExecutable('git');
  if (!git) return undefined;
  const { stdout: directory } = await exec(git, ['--exec-path'], {
    cwd: dirname(git), env: gitEnvironment(), windowsHide: true, timeout: 5_000, maxBuffer: 8_192,
  });
  // Select Git for Windows' companion binary, not a credential helper from repository configuration.
  const execPath = directory.trim();
  if (!isAbsolute(execPath)) throw new Error('Git 未返回有效的安装路径。');
  const helper = resolvePath(execPath, '..', '..', 'bin', 'git-credential-manager.exe');
  try {
    return (await stat(helper)).isFile() ? helper : undefined;
  } catch (error) {
    if (isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return undefined;
    throw error;
  }
}

async function runHelper(helper: string, args: string[], input: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const env = {
    ...gitEnvironment(),
    GCM_CREDENTIAL_STORE: 'none', GCM_PROVIDER: 'github', GCM_GITHUB_AUTHMODES: 'browser', GCM_INTERACTIVE: '1', GCM_TRACE: '0',
    GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL',
  };
  return new Promise((resolve, reject) => {
    const child = spawn(helper, args, { cwd: dirname(helper), env, windowsHide: true, signal, stdio: ['pipe', 'pipe', 'ignore'] });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
      if (output.length > 8192) {
        child.kill();
        reject(new Error('GCM 返回了异常长度的凭据响应。'));
      }
    });
    child.stdin.on('error', () => {
      child.kill();
      reject(signal.aborted ? signal.reason : new Error('无法向 GCM 发起浏览器登录。'));
    });
    child.once('error', () => reject(signal.aborted ? signal.reason : new Error('无法启动 Git Credential Manager。')));
    child.once('close', (code) => {
      if (signal.aborted) reject(signal.reason);
      else if (code === 0) resolve(output);
      else reject(new Error('GCM 没有完成浏览器授权。请检查 GitHub 页面，或取消后重试。'));
    });
    child.stdin.end(input);
  });
}

function parseCredential(output: string): { username: string; token: string } {
  const usernames = output.split(/\r?\n/).filter((line) => line.startsWith('username='));
  const passwords = output.split(/\r?\n/).filter((line) => line.startsWith('password='));
  const username = usernames.length === 1 ? usernames[0]?.slice(9) : undefined;
  const token = passwords.length === 1 ? passwords[0]?.slice(9) : undefined;
  if (!isGithubLogin(username) || !isGcmOAuthToken(token)) {
    throw new Error('GCM 未返回可验证的 GitHub OAuth 凭据。');
  }
  return { username, token };
}

export async function signInWithGcm(helper: string, signal: AbortSignal, run = runHelper): Promise<GcmGithubCredential> {
  const authTimeout = AbortSignal.timeout(5 * 60_000);
  const loginSignal = AbortSignal.any([signal, authTimeout]);
  let credential: ReturnType<typeof parseCredential>;
  try {
    credential = parseCredential(await run(helper, ['get', '--no-ui'], 'protocol=https\nhost=github.com\n\n', loginSignal));
  } catch (error) {
    signal.throwIfAborted();
    if (authTimeout.aborted) throw new Error('等待浏览器授权已超时。');
    throw error;
  }
  signal.throwIfAborted();
  const { username, token } = credential;
  const login = await getGithubLogin(token, signal);
  if (login.toLowerCase() !== username.toLowerCase()) throw new Error('GCM 返回的账号和 GitHub 核对结果不同，未切换登录。');
  return { method: 'gcm', login, token };
}
