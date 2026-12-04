import { CopilotClient } from '@microsoft/copilot-sdk';
import type { Model } from '@microsoft/copilot-sdk';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AccountState, ModelOption } from './contracts.ts';

const initialAccount = (): AccountState => ({
  phase: 'disconnected', login: null, host: null, authType: null, models: [], prompt: null, message: null,
});
export function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/\b(?:gho_|ghu_|ghp_|ghs_|github_pat_)[A-Za-z0-9_]+\b/g, '[redacted]');
}
function modelOption(model: Model): ModelOption {
  return {
    id: model.id, name: model.name, enabled: !model.policy || model.policy.state === 'enabled',
    provider: model.provider?.label ?? '服务未标明来源',
    notices: [
      ...(model.warningText?.dataRetention ? [model.warningText.dataRetention] : []),
      ...(model.warningMessages ?? []).map((item) => item.message),
      ...(model.infoMessages ?? []).map((item) => item.message),
    ],
  };
}

export class CopilotAccount {
  private client: CopilotClient | null = null;
  private value = initialAccount();
  private loginProcess: ChildProcess | null = null;
  private generation = 0;
  private deadline: ReturnType<typeof setTimeout> | null = null;
  private readonly changed: () => void;

  constructor(changed: () => void) {
    this.changed = changed;
  }
  snapshot(): AccountState { return structuredClone(this.value); }
  async connect(): Promise<AccountState> {
    if (this.loginProcess || this.value.phase === 'loading' || this.value.phase === 'authorizing') throw new Error('连接或登录正在进行，请等待完成或取消。');
    const generation = ++this.generation;
    this.set({ ...initialAccount(), phase: 'loading' });
    try {
      const client = await this.ensureClient();
      this.assertGeneration(generation);
      const auth = await client.getAuthStatus();
      this.assertGeneration(generation);
      if (!auth.isAuthenticated) {
        this.set({ ...initialAccount(), phase: 'signed-out', message: '尚未登录 GitHub。可以在浏览器中登录，无需粘贴令牌。' });
        return this.snapshot();
      }
      if (!auth.login || !auth.host) throw new Error('SDK 未返回明确的登录身份，不能宣称账号已连接。');
      const models = (await client.listModels()).map(modelOption);
      this.assertGeneration(generation);
      if (!models.some((model) => model.enabled)) throw new Error('未返回可用模型，请核对 Copilot 许可证和企业模型策略。');
      this.set({
        phase: 'connected', login: auth.login, host: auth.host, authType: auth.authType ?? null,
        models, prompt: null, message: null,
      });
      return this.snapshot();
    } catch (error) {
      if (generation === this.generation) this.set({ ...initialAccount(), phase: 'error', message: errorMessage(error) });
      throw error;
    }
  }
  async login(): Promise<AccountState> {
    if (this.loginProcess || this.value.phase === 'loading' || this.value.phase === 'authorizing') throw new Error('登录已经在进行中。');
    const generation = ++this.generation;
    this.set({ ...initialAccount(), phase: 'authorizing', prompt: { kind: 'browser' } });
    try {
      const executable = fileURLToPath(import.meta.resolve(`@github/copilot-${process.platform}-${process.arch}`));
      const child = spawn(executable, ['login', '--web-flow'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.loginProcess = child;
      let diagnostics = '';
      let deviceShown = false;
      const capture = (chunk: Buffer): void => {
        diagnostics = `${diagnostics}${chunk.toString('utf8')}`.slice(-4000);
        const code = /enter code\s+([A-Z0-9]{4}-[A-Z0-9]{4})/i.exec(diagnostics)?.[1];
        if (code && !deviceShown && generation === this.generation) {
          deviceShown = true;
          const url = 'https://github.com/login/device';
          this.set({ ...this.value, prompt: { kind: 'device', code, url } });
        }
      };
      child.stdout?.on('data', capture);
      child.stderr?.on('data', capture);
      child.once('error', (error) => { if (generation === this.generation) this.loginFailed(error); });
      child.once('close', (code) => {
        if (this.loginProcess === child) this.loginProcess = null;
        if (generation !== this.generation) return;
        this.clearDeadline();
        if (code !== 0) {
          this.loginFailed(new Error(`GitHub 登录失败（退出代码 ${code}）：${errorMessage(diagnostics.trim())}`));
          return;
        }
        void this.reloadAfterLogin(generation).catch((error: unknown) => { if (generation === this.generation) this.loginFailed(error); });
      });
      this.deadline = setTimeout(() => {
        if (generation !== this.generation) return;
        void this.cancelLogin().then(() => {
          if (generation + 1 === this.generation) this.set({ ...initialAccount(), message: '登录等待超时，未把授权视为成功。请重试。' });
        }).catch((error: unknown) => { if (generation + 1 === this.generation) this.loginFailed(error); });
      }, 5 * 60_000);
      return this.snapshot();
    } catch (error) {
      if (generation === this.generation) this.loginFailed(error);
      throw error;
    }
  }
  async cancelLogin(): Promise<AccountState> {
    if (!this.loginProcess && this.value.phase !== 'authorizing') throw new Error('当前没有正在进行的登录。');
    this.generation += 1;
    this.clearDeadline();
    if (this.loginProcess?.pid && !this.loginProcess.kill()) throw new Error('无法停止当前登录进程，未宣称取消成功。');
    this.set({ ...initialAccount(), message: '登录已取消，未把等待授权当作成功。可重新读取已有登录身份。' });
    return this.snapshot();
  }
  async disconnect(): Promise<AccountState> {
    if (this.loginProcess) await this.cancelLogin();
    const generation = ++this.generation;
    this.clearDeadline();
    this.set({ ...initialAccount(), phase: 'loading', message: '正在断开当前应用连接。' });
    const client = this.client;
    this.client = null;
    try {
      if (client) await client.stop();
      this.assertGeneration(generation);
    } catch (error) {
      if (generation === this.generation) {
        this.client = client;
        this.set({ ...initialAccount(), phase: 'error', message: errorMessage(error) });
      }
      throw error;
    }
    this.set({ ...initialAccount(), message: '仅断开当前应用连接；未退出或删除系统中已有的 Copilot 凭据。' });
    return this.snapshot();
  }
  private async ensureClient(): Promise<CopilotClient> {
    const client = this.client ??= new CopilotClient({ mode: 'coding-agent' });
    await client.start();
    return client;
  }
  private async reloadAfterLogin(generation: number): Promise<void> {
    const client = this.client;
    this.client = null;
    if (client) await client.stop();
    if (generation !== this.generation) return;
    this.value = initialAccount();
    await this.connect();
  }
  private loginFailed(error: unknown): void {
    this.generation += 1;
    this.clearDeadline();
    if (this.loginProcess?.pid && !this.loginProcess.kill()) console.error('Login process could not be stopped.');
    console.error('Copilot login failed:', errorMessage(error));
    this.set({ ...initialAccount(), phase: 'error', message: errorMessage(error) });
  }
  private clearDeadline(): void {
    if (this.deadline) clearTimeout(this.deadline);
    this.deadline = null;
  }
  private assertGeneration(generation: number): void {
    if (generation !== this.generation) throw new Error('当前连接已失效，未应用迟到的账号结果。');
  }
  private set(value: AccountState): void { this.value = value; this.changed(); }
}
