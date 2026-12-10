import { CopilotClient } from '@microsoft/copilot-sdk';
import type { CopilotClientOptions, Model } from '@microsoft/copilot-sdk';
import { isGithubHost } from './contracts.ts';
import type { AccountState, ModelOption } from './contracts.ts';
import { isCopilotUserToken } from './githubLogin.ts';
import type { GithubCredential } from './githubLogin.ts';

const initialAccount = (): AccountState => ({
  phase: 'disconnected', login: null, host: null, authType: null, models: [], message: null,
});
export function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+\b/gi, '[redacted]');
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

type Client = Pick<CopilotClient, 'start' | 'stop' | 'getAuthStatus' | 'listModels'>;

export class CopilotAccount {
  private client: Client | null = null;
  private value = initialAccount();
  private generation = 0;
  private readonly changed: () => void;
  private readonly createClient: (options: CopilotClientOptions) => Client;

  constructor(changed: () => void, createClient: (options: CopilotClientOptions) => Client = (options) => new CopilotClient(options)) {
    this.changed = changed;
    this.createClient = createClient;
  }

  snapshot(): AccountState { return structuredClone(this.value); }

  async connect(identity: GithubCredential): Promise<void> {
    const generation = ++this.generation;
    this.set({ ...initialAccount(), phase: 'loading' });
    try {
      await this.stopClient();
      this.assertGeneration(generation);
      if (!isCopilotUserToken(identity.token)) throw new Error('此 GitHub 凭据不能用于 Copilot。请用浏览器重新登录，或使用受支持的 gh 用户授权。');
      const client = this.createClient({ mode: 'coding-agent', github: { token: identity.token, useLoggedInUser: false } });
      this.client = client;
      await client.start();
      this.assertGeneration(generation);
      const auth = await client.getAuthStatus();
      this.assertGeneration(generation);
      if (!auth.isAuthenticated) throw new Error('此 GitHub 登录未获 Copilot 授权。请检查 Copilot 许可和组织策略，或单独切换 Copilot 账号。');
      if ((auth.login && auth.login.toLowerCase() !== identity.login.toLowerCase()) || (auth.host && !isGithubHost(auth.host))) {
        throw new Error('Copilot 返回的身份与授权账号不符，未读取模型。');
      }
      const models = (await client.listModels()).map(modelOption);
      this.assertGeneration(generation);
      if (!models.some((model) => model.enabled)) throw new Error('当前账号没有可用 Copilot 模型，请检查许可证和组织模型策略。');
      // The explicit token was already bound to this GitHub identity by /user, even if SDK auth metadata omits the login.
      this.set({
        phase: 'connected', login: identity.login, host: 'https://github.com', authType: auth.authType ?? null, models, message: null,
      });
    } catch (error) {
      this.assertGeneration(generation);
      const message = errorMessage(error);
      this.set({ ...initialAccount(), phase: 'error', message });
      try { await this.stopClient(); } catch (stopError) { console.error('Copilot disconnect:', errorMessage(stopError)); }
      throw new Error(message);
    }
  }

  async disconnect(message: string | null = null): Promise<void> {
    const generation = ++this.generation;
    this.set({ ...initialAccount(), message });
    try {
      await this.stopClient();
    } catch (error) {
      if (generation === this.generation) this.set({ ...initialAccount(), phase: 'error', message: errorMessage(error) });
      throw new Error(errorMessage(error));
    }
  }

  private async stopClient(): Promise<void> {
    const previous = this.client;
    if (!previous) return;
    const errors = await previous.stop();
    if (this.client === previous) this.client = null;
    if (errors.length) throw new Error(`Copilot 未能正常断开：${errors.map(errorMessage).join('；')}`);
  }
  private assertGeneration(generation: number): void {
    if (generation !== this.generation) throw new Error('当前连接已失效，未应用迟到的账号结果。');
  }
  private set(value: AccountState): void { this.value = value; this.changed(); }
}
