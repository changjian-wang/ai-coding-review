import { errorMessage } from './copilot.ts';
import type { CopilotAccount } from './copilot.ts';
import type { LoginMethod, LoginProgress, LoginState, LoginTarget } from './contracts.ts';
import { GithubAuthorizationExpired, getGithubLogin, signInWithBrowser } from './githubLogin.ts';
import type { GcmGithubCredential, GithubCredential, GithubLoginStore, SavedGithubAccount, SavedGithubLogins } from './githubLogin.ts';
import { readGhAccount } from './repositoryAccount.ts';

interface Attempt extends LoginProgress {
  controller: AbortController;
  browserUrl: string | null;
}
interface AccountDependencies {
  authOrigin: string | null;
  store: Pick<GithubLoginStore, 'load' | 'save'>;
  copilot: Pick<CopilotAccount, 'connect' | 'disconnect'>;
  openBrowser: (url: string) => Promise<void>;
  onBrowserLogin?: () => void;
  changed: () => void;
  readGh?: typeof readGhAccount;
  signInWithGcm?: (signal: AbortSignal) => Promise<GcmGithubCredential>;
}

const targets: LoginTarget[] = ['github', 'copilot'];
const signedOut: SavedGithubLogins = { github: null, copilot: null };
type ActiveLogins = Record<LoginTarget, GithubCredential | null>;

function reference(credential: GithubCredential): SavedGithubAccount {
  return credential.method === 'gh' ? { method: 'gh', login: credential.login } : credential;
}
function isCurrent(credential: GithubCredential | null): credential is GithubCredential {
  return credential !== null && (credential.method !== 'browser' || credential.expiresAt > Date.now());
}

export class GithubAccounts {
  private readonly deps: AccountDependencies;
  private saved = signedOut;
  private active: ActiveLogins = { github: null, copilot: null };
  private attempt: Attempt | null = null;
  private failure: LoginState['error'] = null;
  private restoring = true;
  private loaded = false;
  private saving: Promise<void> | null = null;
  private refreshing = false;
  private closed = false;
  private readonly restoreController = new AbortController();
  private expiry: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: AccountDependencies) { this.deps = deps; }

  snapshot(): LoginState {
    const { attempt } = this;
    return {
      github: this.active.github?.login ?? null,
      copilotOverride: this.saved.copilot?.login ?? null,
      browserAvailable: this.deps.authOrigin !== null,
      gcmAvailable: this.deps.signInWithGcm !== undefined,
      restoring: this.restoring,
      pending: attempt ? {
        target: attempt.target, method: attempt.method, browserReady: attempt.browserReady, saving: attempt.saving, message: attempt.message,
      } : null,
      error: this.failure && { ...this.failure },
    };
  }

  async restore(): Promise<void> {
    const signal = this.restoreController.signal;
    try {
      this.saved = await this.deps.store.load();
      signal.throwIfAborted();
      this.loaded = true;
      for (const target of targets) {
        const saved = this.saved[target];
        if (!saved) continue;
        try {
          const credential = await this.restoreCredential(saved, signal);
          signal.throwIfAborted();
          this.active[target] = credential;
        } catch (error) {
          signal.throwIfAborted();
          this.failure ??= { target, message: errorMessage(error) };
          console.error('GitHub session restore:', errorMessage(error));
        }
      }
    } catch (error) {
      if (!this.closed) {
        this.failure = { target: 'github', message: errorMessage(error) };
        console.error('GitHub login store:', errorMessage(error));
      }
    } finally {
      this.restoring = false;
      if (!this.closed) this.updateConnection();
    }
  }

  begin(target: LoginTarget, method: LoginMethod, login: string | null): void {
    this.requireIdle();
    if (target === 'copilot' && !isCurrent(this.active.github)) throw new Error('请先登录 GitHub，再单独切换 Copilot 账号。');
    if (method === 'browser' && !this.deps.authOrigin) throw new Error('此版本尚未接入 Review Studio 登录服务，可以使用本机 GitHub CLI。');
    const attempt: Attempt = { target, method, browserReady: false, browserUrl: null, saving: false, message: null, controller: new AbortController() };
    this.attempt = attempt;
    this.failure = null;
    this.deps.changed();
    void this.complete(attempt, login).catch((error: unknown) => {
      if (this.attempt !== attempt || this.closed) return;
      this.attempt = null;
      this.failure = { target, message: errorMessage(error) };
      console.error('GitHub login:', this.failure.message);
      this.deps.changed();
    });
  }

  cancel(): void {
    const attempt = this.attempt;
    if (!attempt || attempt.saving) throw new Error('当前没有可以取消的 GitHub 授权。');
    this.attempt = null;
    attempt.controller.abort();
    this.failure = { target: attempt.target, message: '已取消登录，未切换账号。', cancelled: true };
    this.deps.changed();
  }

  async reopen(): Promise<void> {
    const attempt = this.attempt;
    if (!attempt?.browserUrl || attempt.saving) throw new Error('当前没有可重新打开的 GitHub 浏览器授权。');
    await this.deps.openBrowser(attempt.browserUrl);
    if (this.attempt === attempt) {
      attempt.message = null;
      this.deps.changed();
    }
  }

  async followGithub(): Promise<void> {
    this.requireIdle();
    if (!isCurrent(this.active.github)) throw new Error('请先登录 GitHub，再恢复 Copilot 跟随。');
    await this.replaceSaved({ ...this.saved, copilot: null }, { ...this.active, copilot: null });
  }

  async signOut(): Promise<void> {
    this.requireIdle();
    await this.replaceSaved(signedOut, { github: null, copilot: null });
  }

  async refreshCopilot(): Promise<void> {
    this.requireIdle();
    const target = this.saved.copilot ? 'copilot' : 'github';
    const saved = this.saved[target];
    if (!saved || !isCurrent(this.active.github)) throw new Error('当前 GitHub 授权不可用，请先重新登录。');
    const signal = this.restoreController.signal;
    this.refreshing = true;
    try {
      let credential: GithubCredential;
      try {
        credential = await this.restoreCredential(saved, signal);
      } catch (error) {
        if (error instanceof GithubAuthorizationExpired && !this.closed) {
          this.active[target] = null;
          this.failure = { target, message: error.message };
          this.updateConnection();
        }
        throw error;
      }
      signal.throwIfAborted();
      if (!isCurrent(this.active.github) || !isCurrent(credential)) throw new GithubAuthorizationExpired();
      this.active[target] = credential;
      if (this.failure?.target === target) this.failure = null;
      this.scheduleExpiry();
      await this.deps.copilot.connect(credential);
    } finally { this.refreshing = false; }
  }

  async disconnectCopilot(): Promise<void> {
    this.requireIdle();
    await this.deps.copilot.disconnect();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.restoreController.abort();
    this.attempt?.controller.abort();
    if (this.expiry) clearTimeout(this.expiry);
    const results = await Promise.allSettled([this.deps.copilot.disconnect(), this.saving]);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw new Error(errorMessage(failure.reason));
  }

  private async complete(attempt: Attempt, login: string | null): Promise<void> {
    const { signal } = attempt.controller;
    let credential: GithubCredential;
    if (attempt.method === 'gh') {
      credential = { method: 'gh', ...await this.readGh(login, signal) };
    } else if (attempt.method === 'gcm') {
      if (!this.deps.signInWithGcm) throw new Error('未找到 Git for Windows 自带的 Git Credential Manager。');
      credential = await this.deps.signInWithGcm(signal);
    } else {
      const origin = this.deps.authOrigin;
      if (!origin) throw new Error('Review Studio 登录服务尚未接入。');
      credential = await signInWithBrowser(origin, async (url) => {
        signal.throwIfAborted();
        attempt.browserUrl = url;
        attempt.browserReady = true;
        this.deps.changed();
        try { await this.deps.openBrowser(url); } catch {
          if (this.attempt !== attempt || !attempt.browserReady) return;
          attempt.message = '未能打开浏览器。请重试打开 GitHub 授权页。';
          this.deps.changed();
        }
      }, signal, () => {
        attempt.browserReady = false;
        attempt.browserUrl = null;
        attempt.message = '已收到浏览器回调，正在核对 GitHub 身份。';
        this.deps.changed();
      });
    }
    signal.throwIfAborted();
    if (!isCurrent(credential) || (attempt.target === 'copilot' && !isCurrent(this.active.github))) {
      throw new GithubAuthorizationExpired();
    }
    attempt.saving = true;
    attempt.browserReady = false;
    attempt.browserUrl = null;
    attempt.message = null;
    this.deps.changed();
    const saved = { ...this.saved, [attempt.target]: reference(credential) };
    await this.save(saved);
    signal.throwIfAborted();
    this.saved = saved;
    this.active[attempt.target] = credential;
    this.attempt = null;
    this.failure = null;
    this.updateConnection();
    if (attempt.method !== 'gh') this.deps.onBrowserLogin?.();
  }

  private readGh(login: string | null, signal: AbortSignal): Promise<{ login: string; token: string }> {
    return (this.deps.readGh ?? readGhAccount)(login, signal);
  }

  private async restoreCredential(saved: SavedGithubAccount, signal: AbortSignal): Promise<GithubCredential> {
    if (saved.method === 'browser' && saved.expiresAt <= Date.now()) throw new GithubAuthorizationExpired();
    const credential: GithubCredential = saved.method === 'gh' ? { method: 'gh', ...await this.readGh(saved.login, signal) }
      : { ...saved, login: await getGithubLogin(saved.token, signal) };
    if (credential.login.toLowerCase() !== saved.login.toLowerCase()) throw new Error('已保存的 GitHub 授权不再对应原账号，请重新登录。');
    return credential;
  }

  private async replaceSaved(saved: SavedGithubLogins, active: ActiveLogins): Promise<void> {
    await this.save(saved);
    if (this.closed) return;
    this.saved = saved;
    this.active = active;
    this.failure = null;
    this.updateConnection();
  }

  private async save(logins: SavedGithubLogins): Promise<void> {
    const pending = this.deps.store.save(logins);
    this.saving = pending;
    try { await pending; } finally { this.saving = null; }
  }

  private copilotCredential(): GithubCredential | null {
    if (!isCurrent(this.active.github)) return null;
    const credential = this.saved.copilot ? this.active.copilot : this.active.github;
    return isCurrent(credential) ? credential : null;
  }

  private updateConnection(): void {
    if (this.closed) return;
    for (const target of targets) {
      const credential = this.active[target];
      if (credential && !isCurrent(credential)) {
        this.active[target] = null;
        if (target === 'github' || this.failure?.target !== 'github') this.failure = { target, message: new GithubAuthorizationExpired().message };
      }
    }
    if (!this.active.github && this.attempt?.target === 'copilot' && !this.attempt.saving) {
      this.attempt.controller.abort();
      this.attempt = null;
    }
    this.scheduleExpiry();
    const credential = this.copilotCredential();
    const change = credential ? this.deps.copilot.connect(credential) : this.deps.copilot.disconnect(
      this.active.github && this.saved.copilot ? '独立 Copilot 授权不可用。请重新登录，或恢复跟随 GitHub。' : null);
    this.deps.changed();
    void change.catch((error: unknown) => console.error('Copilot connection:', errorMessage(error)));
  }

  private scheduleExpiry(): void {
    if (this.expiry) clearTimeout(this.expiry);
    this.expiry = null;
    const userExpiries = Object.values(this.active).flatMap((credential) => credential?.method === 'browser' ? [credential.expiresAt] : []);
    if (!userExpiries.length) return;
    this.expiry = setTimeout(() => this.updateConnection(), Math.max(0, Math.min(Math.min(...userExpiries) - Date.now(), 2_147_483_647)));
    this.expiry.unref();
  }

  private requireIdle(): void {
    if (this.closed || this.restoring || this.attempt || this.saving || this.refreshing) throw new Error('登录或连接操作正在进行，请稍候或先取消授权。');
    if (!this.loaded) throw new Error('本机 GitHub 登录记录未成功读取，未覆盖原记录。');
  }
}
