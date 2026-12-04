export const checkDefinitions = [
  { id: 'correctness', title: '功能与契约正确性', description: '核对返回值、边界条件、状态迁移和业务不变量。' },
  { id: 'security', title: '权限与数据边界', description: '区分角色鉴权与数据范围，核对输入和敏感数据路径。' },
  { id: 'reliability', title: '失败与并发可靠性', description: '核对错误路径、幂等、资源释放、重试和事务保障。' },
] as const;
export type CheckId = typeof checkDefinitions[number]['id'];

export interface ReviewPolicy {
  revision: number;
  enabledChecks: CheckId[];
  repositoryInstructions: Record<string, string>;
}
export interface Preferences {
  version: 1;
  selectedModel: string | null;
  reviewPolicy: ReviewPolicy;
}
export interface ModelOption {
  id: string;
  name: string;
  enabled: boolean;
  provider: string;
  notices: string[];
}
export type LoginPrompt =
  | { kind: 'browser' }
  | { kind: 'device'; code: string; url: string };
export interface AccountState {
  phase: 'disconnected' | 'loading' | 'signed-out' | 'connected' | 'authorizing' | 'error';
  login: string | null;
  host: string | null;
  authType: string | null;
  models: ModelOption[];
  prompt: LoginPrompt | null;
  message: string | null;
}
export interface DesktopState {
  account: AccountState;
  preferences: Preferences;
  checkDefinitions: typeof checkDefinitions;
}
export type DesktopRequest =
  | { kind: 'state' | 'connect' | 'login' | 'cancel-login' | 'disconnect' }
  | { kind: 'select-model'; model: string }
  | { kind: 'save-policy'; enabledChecks: CheckId[]; repositoryInstructions: Record<string, string> };
export type DesktopResult = { ok: true; state: DesktopState } | { ok: false; error: string };
export interface DesktopBridge {
  request(request: DesktopRequest): Promise<DesktopResult>;
  onState(handler: (state: DesktopState) => void): () => void;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function parsePolicy(value: unknown): ReviewPolicy {
  if (!isRecord(value) || !Number.isSafeInteger(value['revision']) || Number(value['revision']) < 1
    || !Array.isArray(value['enabledChecks']) || !isRecord(value['repositoryInstructions'])) {
    throw new Error('审查规范格式无效，原配置未覆盖。');
  }
  const enabledChecks: CheckId[] = [];
  for (const id of value['enabledChecks']) {
    const definition = checkDefinitions.find((item) => item.id === id);
    if (!definition || enabledChecks.includes(definition.id)) throw new Error('检查项未知或重复，原配置未覆盖。');
    enabledChecks.push(definition.id);
  }
  const repositoryInstructions: Record<string, string> = {};
  for (const [repo, text] of Object.entries(value['repositoryInstructions'])) {
    if (!/^[\w.-]+(?:\/[\w.-]+)?$/.test(repo) || ['__proto__', 'constructor', 'prototype'].includes(repo)
      || typeof text !== 'string' || text.length > 12000) throw new Error('仓库规则名称或内容无效，原配置未覆盖。');
    repositoryInstructions[repo] = text;
  }
  return { revision: Number(value['revision']), enabledChecks, repositoryInstructions };
}
export function parsePreferences(value: unknown): Preferences {
  if (!isRecord(value) || value['version'] !== 1
    || value['selectedModel'] !== null && (typeof value['selectedModel'] !== 'string' || value['selectedModel'].length > 200)) {
    throw new Error('本机偏好格式无效，未用默认值覆盖文件。');
  }
  return {
    version: 1,
    selectedModel: value['selectedModel'] === null ? null : String(value['selectedModel']),
    reviewPolicy: parsePolicy(value['reviewPolicy']),
  };
}
export function parseRequest(value: unknown): DesktopRequest {
  if (!isRecord(value)) throw new Error('无效的桌面请求。');
  const kind = value['kind'];
  if (kind === 'state' || kind === 'connect' || kind === 'login' || kind === 'cancel-login' || kind === 'disconnect') return { kind };
  if (kind === 'select-model' && typeof value['model'] === 'string' && value['model'].length <= 200) return { kind, model: value['model'] };
  if (kind === 'save-policy') {
    const policy = parsePolicy({ revision: 1, enabledChecks: value['enabledChecks'], repositoryInstructions: value['repositoryInstructions'] });
    return { kind, enabledChecks: policy.enabledChecks, repositoryInstructions: policy.repositoryInstructions };
  }
  throw new Error('请求类型或参数无效。');
}
export function defaultPreferences(): Preferences {
  return { version: 1, selectedModel: null, reviewPolicy: { revision: 1, enabledChecks: checkDefinitions.map((item) => item.id), repositoryInstructions: {} } };
}

export function parseDesktopState(value: unknown): DesktopState {
  if (!isRecord(value) || !isRecord(value['account'])) throw new Error('桌面状态格式无效。');
  const raw = value['account'];
  const phase = (['disconnected', 'loading', 'signed-out', 'connected', 'authorizing', 'error'] as const).find((item) => item === raw['phase']);
  const nullableText = (item: unknown): string | null => {
    if (item === null || typeof item === 'string') return item;
    throw new Error('桌面状态包含无效文本字段。');
  };
  if (!phase || !Array.isArray(raw['models'])) throw new Error('账号或模型状态无效。');
  const models: ModelOption[] = raw['models'].map((item: unknown) => {
    if (!isRecord(item) || typeof item['id'] !== 'string' || typeof item['name'] !== 'string' || typeof item['enabled'] !== 'boolean'
      || typeof item['provider'] !== 'string' || !Array.isArray(item['notices']) || item['notices'].some((text) => typeof text !== 'string')) {
      throw new Error('模型目录格式无效。');
    }
    return { id: item['id'], name: item['name'], enabled: item['enabled'], provider: item['provider'], notices: item['notices'].map(String) };
  });
  let prompt: LoginPrompt | null = null;
  if (raw['prompt'] !== null) {
    const item = raw['prompt'];
    if (!isRecord(item)) throw new Error('登录步骤格式无效。');
    if (item['kind'] === 'browser') prompt = { kind: 'browser' };
    else if (item['kind'] === 'device' && typeof item['code'] === 'string' && typeof item['url'] === 'string') prompt = { kind: 'device', code: item['code'], url: item['url'] };
    else throw new Error('未知登录步骤。');
  }
  return {
    account: { phase, login: nullableText(raw['login']), host: nullableText(raw['host']), authType: nullableText(raw['authType']), models, prompt, message: nullableText(raw['message']) },
    preferences: parsePreferences(value['preferences']),
    checkDefinitions,
  };
}
