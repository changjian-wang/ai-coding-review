import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { isGithubLogin, isRecord, parseGithubClientId } from './contracts.ts';
import type { LoginTarget } from './contracts.ts';

const githubUserUrl = 'https://api.github.com/user';

export class GithubAuthorizationExpired extends Error {
  constructor(message = 'GitHub 授权已过期或失效，请重新登录。') { super(message); }
}

export type GcmGithubCredential = { method: 'gcm'; login: string; token: string };
export type SavedGithubAccount =
  | { method: 'gh'; login: string }
  | GcmGithubCredential
  | { method: 'browser'; login: string; token: string; expiresAt: number };
export type GithubCredential =
  | (Extract<SavedGithubAccount, { method: 'gh' }> & { token: string })
  | Exclude<SavedGithubAccount, { method: 'gh' }>;
export type SavedGithubLogins = Record<LoginTarget, SavedGithubAccount | null>;

export function isCopilotUserToken(token: unknown): token is string {
  return typeof token === 'string' && /^(?:gho_|ghu_|github_pat_)[A-Za-z0-9_]+$/.test(token);
}

export function isGcmOAuthToken(token: unknown): token is string {
  return typeof token === 'string' && /^gho_[A-Za-z0-9_]{1,512}$/.test(token);
}

async function requestJson(url: string, init: RequestInit, signal: AbortSignal, service = 'GitHub'): Promise<Record<string, unknown>> {
  signal.throwIfAborted();
  let response: Response;
  try {
    response = await fetch(url, {
      ...init, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
  } catch {
    signal.throwIfAborted();
    throw new Error(`无法连接 ${service}，请检查网络后重试。`);
  }
  if (url === githubUserUrl && response.status === 401) throw new GithubAuthorizationExpired();
  if (!response.ok) throw new Error(`${service}请求未成功（HTTP ${response.status}），请重试或检查应用授权。`);
  let value: unknown;
  try { value = await response.json(); } catch { throw new Error(`${service}返回了无效的登录响应。`); }
  signal.throwIfAborted();
  if (!isRecord(value)) throw new Error(`${service}返回了无效的登录响应。`);
  return value;
}

export async function getGithubLogin(token: string, signal: AbortSignal): Promise<string> {
  const identity = await requestJson(githubUserUrl, {
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'User-Agent': 'Review-Studio' },
  }, signal);
  if (!isGithubLogin(identity.login)) throw new Error('GitHub 未返回可核实的账号，未完成登录。');
  return identity.login;
}

function postAuth(origin: string, path: string, body: object, signal: AbortSignal): Promise<Record<string, unknown>> {
  return requestJson(`${origin}/oauth/github/${path}`, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }, signal, 'Review Studio 授权服务');
}

export function isLocalAuthOrigin(origin: string): boolean {
  const url = URL.parse(origin);
  return url?.origin === origin && url.protocol === 'http:' && url.hostname === '127.0.0.1' && Number(url.port) >= 1024;
}

export async function signInWithBrowser(
  origin: string, open: (url: string) => Promise<void>, signal: AbortSignal, onCallback: () => void = () => {},
): Promise<Extract<GithubCredential, { method: 'browser' }>> {
  const auth = URL.parse(origin);
  if (!auth || auth.origin !== origin || (auth.protocol !== 'https:' && !isLocalAuthOrigin(origin))) {
    throw new Error('Review Studio 授权服务必须使用 HTTPS；开发验证仅允许指定端口的 127.0.0.1。');
  }
  const timeout = AbortSignal.timeout(5 * 60_000);
  const lifetime = AbortSignal.any([signal, timeout]);
  lifetime.throwIfAborted();
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  let state: string | null = null, host = '', handled = false;
  type Callback = { code: string } | { error: string };
  let finish!: (result: Callback | null) => void;
  const callback = new Promise<Callback | null>((resolve) => { finish = resolve; });
  const onAbort = () => finish(null);
  lifetime.addEventListener('abort', onAbort, { once: true });
  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 10_000, requestTimeout: 10_000 }, (req, res) => {
    const local = `http://${host}`;
    const url = URL.canParse(req.url ?? '', local) ? new URL(req.url ?? '', local) : null;
    const [code, ...moreCodes] = url?.searchParams.getAll('code') ?? [];
    const [oauthError, ...moreErrors] = url?.searchParams.getAll('error') ?? [];
    const result = !moreCodes.length && !moreErrors.length && (
      code && !oauthError && /^[A-Za-z0-9_-]{1,256}$/.test(code) ? { code }
        : !code && (oauthError === 'access_denied' || oauthError === 'authorization_failed') ? { error: oauthError } : null);
    const valid = !lifetime.aborted && !handled && state !== null && req.method === 'GET' && req.headers.host === host
      && url?.origin === local && url.pathname === '/oauth/review-studio'
      && url.searchParams.getAll('state').length === 1 && url.searchParams.get('state') === state && result;
    res.writeHead(valid ? 200 : 400, {
      'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", Connection: 'close',
    });
    if (!valid) { res.end('此登录回调无效，请返回 Review Studio。'); return; }
    handled = true;
    res.end('error' in valid ? 'GitHub 未完成授权，请返回 Review Studio。' : '已收到 GitHub 授权，请返回 Review Studio。');
    finish(valid);
  });
  try {
    await once(server.listen({ port: 0, host: '127.0.0.1', signal: lifetime }), 'listening', { signal: lifetime });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('无法启动本机登录回调。');
    host = `127.0.0.1:${address.port}`;
    const started = await postAuth(origin, 'start', { port: address.port, challenge }, lifetime);
    if (typeof started.state !== 'string' || !/^[A-Za-z0-9_-]{1,300}\.[A-Za-z0-9_-]{43}$/.test(started.state)) {
      throw new Error('授权服务未返回有效的登录请求。');
    }
    state = started.state;
    const authorize = new URL('https://github.com/login/oauth/authorize');
    authorize.search = new URLSearchParams({
      client_id: parseGithubClientId(started.clientId), redirect_uri: `${origin}/oauth/github/callback`,
      state, code_challenge: challenge, code_challenge_method: 'S256', prompt: 'select_account', scope: 'offline_access',
    }).toString();
    // Releasing the callback listener must not depend on the browser launch completing.
    const result = await Promise.race([callback, open(authorize.href).then(() => callback)]);
    lifetime.throwIfAborted();
    if (!result || 'error' in result) {
      throw new Error(result?.error === 'access_denied' ? 'GitHub 授权未获同意，未切换账号。' : 'GitHub 未完成授权，请检查账号或组织策略后重试。');
    }
    onCallback();
    const reply = await postAuth(origin, 'exchange', { code: result.code, state, verifier }, lifetime);
    const { token, expiresIn } = reply;
    if (typeof token !== 'string' || !/^ghu_[A-Za-z0-9_]+$/.test(token)
      || typeof expiresIn !== 'number' || !Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 86_400) {
      throw new Error('授权服务未返回有效的限时 GitHub 用户授权。');
    }
    const expiresAt = Date.now() + expiresIn * 1_000;
    const login = await getGithubLogin(token, lifetime);
    return { method: 'browser', login, token, expiresAt };
  } catch (error) {
    if (timeout.aborted && !signal.aborted) throw new Error('GitHub 浏览器授权已超时，请重新登录。');
    throw error;
  } finally {
    lifetime.removeEventListener('abort', onAbort);
    server.close();
    if (!handled) server.closeAllConnections();
  }
}

function parseSavedAccount(raw: unknown): SavedGithubAccount | null {
  if (raw === null) return null;
  if (isRecord(raw) && isGithubLogin(raw.login)) {
    if (raw.method === 'gh') return { method: 'gh', login: raw.login };
    if (raw.method === 'gcm' && isGcmOAuthToken(raw.token)) return { method: 'gcm', login: raw.login, token: raw.token };
    if (raw.method === 'browser' && isCopilotUserToken(raw.token) && typeof raw.expiresAt === 'number'
      && Number.isSafeInteger(raw.expiresAt) && raw.expiresAt > 0) {
      return { method: 'browser', login: raw.login, token: raw.token, expiresAt: raw.expiresAt };
    }
  }
  throw new Error('本机 GitHub 登录记录无效，未覆盖原记录。');
}

export class GithubLoginStore {
  private readonly path: string;
  private readonly seal: (value: string) => Buffer;
  private readonly unseal: (value: Buffer) => string;

  constructor(path: string, seal: (value: string) => Buffer, unseal: (value: Buffer) => string) {
    this.path = path;
    this.seal = seal;
    this.unseal = unseal;
  }

  async load(): Promise<SavedGithubLogins> {
    let contents: Buffer;
    try { contents = await readFile(this.path); } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return { github: null, copilot: null };
      throw new Error('无法读取本机 GitHub 登录记录，未覆盖原记录。');
    }
    let raw: unknown;
    try { raw = JSON.parse(this.unseal(contents)); } catch {
      throw new Error('无法解密本机 GitHub 登录记录，未覆盖原记录。');
    }
    if (!isRecord(raw) || raw.version !== 1) throw new Error('本机 GitHub 登录记录无效，未覆盖原记录。');
    const github = parseSavedAccount(raw.github), copilot = parseSavedAccount(raw.copilot);
    if (!github && copilot) throw new Error('独立 Copilot 登录没有对应的 GitHub 主登录，未恢复连接。');
    return { github, copilot };
  }

  async save(logins: SavedGithubLogins): Promise<void> {
    const contents = this.seal(JSON.stringify({ version: 1, ...logins }));
    try {
      await mkdir(dirname(this.path), { recursive: true });
      const temporary = `${this.path}.tmp`;
      await writeFile(temporary, contents, { mode: 0o600 });
      await rename(temporary, this.path);
    } catch {
      throw new Error('无法保存本机 GitHub 登录记录，未切换账号。');
    }
  }
}
