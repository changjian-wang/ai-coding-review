import type { LocalGitRequest, LocalGitResult } from './localGitContract.ts';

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
  // Keep the old value on disk for older desktop builds; new model choices belong to each Chat.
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
export interface AccountState {
  phase: 'disconnected' | 'loading' | 'connected' | 'error';
  login: string | null;
  host: string | null;
  authType: string | null;
  models: ModelOption[];
  message: string | null;
}
export type LoginTarget = 'github' | 'copilot';
export type LoginMethod = 'browser' | 'gh' | 'gcm';
export interface LoginProgress {
  target: LoginTarget;
  method: LoginMethod;
  browserReady: boolean;
  saving: boolean;
  message: string | null;
}
export interface LoginState {
  github: string | null;
  copilotOverride: string | null;
  browserAvailable: boolean;
  gcmAvailable: boolean;
  restoring: boolean;
  pending: LoginProgress | null;
  error: { target: LoginTarget; message: string; cancelled?: true } | null;
}
export interface DesktopState {
  account: AccountState;
  login: LoginState;
  preferences: Preferences;
  checkDefinitions: typeof checkDefinitions;
}
export type DesktopRequest =
  | { kind: 'state' | 'connect' | 'cancel-login' | 'reopen-login' | 'disconnect' | 'follow-github' | 'sign-out' }
  | { kind: 'start-login'; target: LoginTarget; method: LoginMethod; login: string | null }
  | { kind: 'save-policy'; enabledChecks: CheckId[]; repositoryInstructions: Record<string, string> };
export type DesktopResult = { ok: true; state: DesktopState } | { ok: false; error: string };
export interface DesktopBridge {
  request(request: DesktopRequest): Promise<DesktopResult>;
  localGit(request: LocalGitRequest): Promise<LocalGitResult>;
  onState(handler: (state: DesktopState) => void): () => void;
}

function isLoginTarget(value: unknown): value is LoginTarget {
  return value === 'github' || value === 'copilot';
}
function isLoginMethod(value: unknown): value is LoginMethod {
  return value === 'browser' || value === 'gh' || value === 'gcm';
}
export function isGithubHost(value: string | null | undefined): boolean {
  return /^(?:https:\/\/)?github\.com\/?$/i.test(value ?? '');
}

function nullableText(item: unknown): string | null {
  if (item === null || typeof item === 'string') return item;
  throw new Error('桌面状态包含无效文本字段。');
}
function parseLoginState(value: unknown): LoginState {
  if (!isRecord(value) || (value.github !== null && !isGithubLogin(value.github))
    || (value.copilotOverride !== null && !isGithubLogin(value.copilotOverride))
    || typeof value.browserAvailable !== 'boolean' || typeof value.gcmAvailable !== 'boolean' || typeof value.restoring !== 'boolean') {
    throw new Error('GitHub 登录状态格式无效。');
  }
  let pending: LoginProgress | null = null;
  if (value.pending !== null) {
    const item = value.pending;
    if (!isRecord(item) || !isLoginTarget(item.target) || !isLoginMethod(item.method) || typeof item.saving !== 'boolean'
      || typeof item.browserReady !== 'boolean' || (item.browserReady && item.method !== 'browser')) {
      throw new Error('GitHub 授权步骤无效。');
    }
    pending = { target: item.target, method: item.method, browserReady: item.browserReady, saving: item.saving, message: nullableText(item.message) };
  }
  let error: LoginState['error'] = null;
  if (value.error !== null) {
    if (!isRecord(value.error) || !isLoginTarget(value.error.target) || typeof value.error.message !== 'string'
      || (value.error.cancelled !== undefined && value.error.cancelled !== true)) throw new Error('GitHub 登录错误格式无效。');
    error = { target: value.error.target, message: value.error.message, ...(value.error.cancelled === true ? { cancelled: true } : {}) };
  }
  return {
    github: value.github, copilotOverride: value.copilotOverride, browserAvailable: value.browserAvailable,
    gcmAvailable: value.gcmAvailable, restoring: value.restoring, pending, error,
  };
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
export function isGithubLogin(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,99}$/i.test(value) && !/^(?:gh[pousr]_|github_pat_)/i.test(value);
}

function parseOptionalLogin(value: unknown): string | null {
  if (value === null) return null;
  const login = typeof value === 'string' ? value.trim() : value;
  if (isGithubLogin(login)) return login;
  throw new Error('请填写 GitHub 用户名，不要填写邮箱、网址或令牌。');
}

export function parseGithubClientId(value: unknown): string {
  const id = typeof value === 'string' ? value.trim() : '';
  if (id.length > 100 || !/^Iv(?:\d+\.)?[A-Za-z0-9]{12,}$/.test(id)) {
    throw new Error('Review Studio 授权服务的 GitHub App 配置无效。');
  }
  return id;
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
  if (kind === 'state' || kind === 'connect' || kind === 'cancel-login' || kind === 'reopen-login'
    || kind === 'disconnect' || kind === 'follow-github' || kind === 'sign-out') return { kind };
  if (kind === 'start-login' && isLoginTarget(value.target) && isLoginMethod(value.method)) {
    return { kind, target: value.target, method: value.method, login: value.method === 'gh' ? parseOptionalLogin(value.login) : null };
  }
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
  const phase = (['disconnected', 'loading', 'connected', 'error'] as const).find((item) => item === raw['phase']);
  if (!phase || !Array.isArray(raw['models'])) throw new Error('账号或模型状态无效。');
  const models: ModelOption[] = raw['models'].map((item: unknown) => {
    if (!isRecord(item) || typeof item['id'] !== 'string' || typeof item['name'] !== 'string' || typeof item['enabled'] !== 'boolean'
      || typeof item['provider'] !== 'string' || !Array.isArray(item['notices']) || item['notices'].some((text) => typeof text !== 'string')) {
      throw new Error('模型目录格式无效。');
    }
    return { id: item['id'], name: item['name'], enabled: item['enabled'], provider: item['provider'], notices: item['notices'].map(String) };
  });
  const account: AccountState = { phase, login: nullableText(raw['login']), host: nullableText(raw['host']), authType: nullableText(raw['authType']), models, message: nullableText(raw['message']) };
  const login = parseLoginState(value.login);
  const expected = login.copilotOverride ?? login.github;
  if (phase === 'connected' && (!login.github || !expected || account.login?.toLowerCase() !== expected.toLowerCase() || !isGithubHost(account.host))) {
    throw new Error('Copilot 状态与当前授权账号不符。');
  }
  return { account, login, preferences: parsePreferences(value.preferences), checkDefinitions };
}
