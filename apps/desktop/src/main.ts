import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkDefinitions, parseRequest } from './contracts.ts';
import type { DesktopResult, DesktopState } from './contracts.ts';
import { PreferenceStore } from './preferences.ts';
import { CopilotAccount, errorMessage } from './copilot.ts';
import { openLocalRepository } from './localGit.ts';
import type { GitSnapshot } from './localGit.ts';
import { parseLocalGitRequest } from './localGitContract.ts';
import type { LocalGitResult } from './localGitContract.ts';
import { LocalReviewTasks } from './localReviewTasks.ts';
import { GithubAccounts } from './githubAccounts.ts';
import { GithubLoginStore, isLocalAuthOrigin } from './githubLogin.ts';
import { findGcmExecutable, signInWithGcm } from './gcmLogin.ts';

declare const REVIEW_STUDIO_AUTH_ORIGIN: string | null;

app.setName('Review Studio Desktop');
if (process.platform === 'win32') app.setAppUserModelId('ReviewStudio.Desktop');
const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();
const rendererPath = fileURLToPath(new URL('./renderer/index.html', import.meta.url));
const rendererUrl = pathToFileURL(rendererPath).href;
let window: BrowserWindow | null = null;
let preferenceStore: PreferenceStore;
let preferencesReady = false;
let quitting = false;
let githubAccounts: GithubAccounts | undefined;
interface LocalGitSession {
  busy: boolean;
  repository?: Awaited<ReturnType<typeof openLocalRepository>>;
  active?: GitSnapshot & { id: string };
}
let localGit: LocalGitSession;
let localTasks: LocalReviewTasks;
const externalHosts = new Set(['github.com', 'docs.github.com', 'docs.coderabbit.ai', 'docs.devin.ai']);
const gcmDownloadUrl = 'https://git-scm.com/install/windows';
async function openBrowser(url: string): Promise<void> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || (!externalHosts.has(parsed.hostname) && parsed.href !== gcmDownloadUrl) || parsed.username || parsed.password) {
    throw new Error('已阻止非官方或不安全的外部链接。');
  }
  await shell.openExternal(parsed.href);
}
function pushState(): void {
  if (window && !window.isDestroyed() && preferencesReady && githubAccounts) window.webContents.send('studio:state', snapshot());
}
function focusWindow(): void {
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.focus();
}
const account = new CopilotAccount(pushState);
function snapshot(): DesktopState {
  if (!githubAccounts) throw new Error('GitHub 登录服务尚未初始化。');
  return { account: account.snapshot(), login: githubAccounts.snapshot(), preferences: preferenceStore.snapshot(), checkDefinitions };
}
function requireSafeStorage(): void {
  if (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
    throw new Error('系统凭据保护不可用，未保存 GitHub 登录。');
  }
}
function report(error: unknown): void {
  const message = errorMessage(error);
  console.error(message);
  if (window && !window.isDestroyed()) window.webContents.send('studio:error', message);
}
function requireReviewPage(event: IpcMainInvokeEvent): BrowserWindow {
  if (!window || event.sender !== window.webContents) throw new Error('请求不来自可信的应用主页面。');
  const frame = event.senderFrame, mainFrame = window.webContents.mainFrame;
  if (!frame || frame.processId !== mainFrame.processId || frame.routingId !== mainFrame.routingId) throw new Error('请求不来自可信的应用主框架。');
  const frameUrl = new URL(frame.url);
  frameUrl.hash = '';
  if (frameUrl.href !== rendererUrl) throw new Error('请求不来自可信的应用主页面。');
  return window;
}
function createWindow(): void {
  localGit = { busy: false };
  window = new BrowserWindow({
    width: 1440, height: 920, minWidth: 900, minHeight: 650, title: 'Review Studio · 桌面原型',
    backgroundColor: '#f4f6fb',
    webPreferences: { preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  window.on('page-title-updated', (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(({ url }) => { void openBrowser(url).catch(report); return { action: 'deny' }; });
  window.webContents.on('will-navigate', (event, url) => { if (url !== rendererUrl) event.preventDefault(); });
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.on('closed', () => { window = null; });
  void window.loadFile(rendererPath).catch(report);
}
app.whenReady().then(async () => {
  if (!primaryInstance) return;
  const devAuthOrigin = app.isPackaged ? null : process.env.REVIEW_STUDIO_DEV_AUTH_ORIGIN?.trim() || null;
  if (devAuthOrigin && !isLocalAuthOrigin(devAuthOrigin)) {
    throw new Error('开发授权地址必须为 http://127.0.0.1:<端口>，端口范围为 1024–65535。');
  }
  const userData = app.getPath('userData');
  preferenceStore = new PreferenceStore(join(userData, 'preferences.json'));
  localTasks = new LocalReviewTasks(join(userData, 'local-review-tasks.json'));
  try { await preferenceStore.load(); preferencesReady = true; } catch (error) { console.error('Preferences could not be loaded:', errorMessage(error)); }
  const gcm = await findGcmExecutable().catch((error: unknown) => {
    console.error('Git Credential Manager discovery:', errorMessage(error));
    return undefined;
  });
  const identities = new GithubAccounts({
    authOrigin: devAuthOrigin ?? REVIEW_STUDIO_AUTH_ORIGIN,
    store: new GithubLoginStore(join(userData, 'github-logins.enc'),
      (value) => { requireSafeStorage(); return safeStorage.encryptString(value); },
      (value) => { requireSafeStorage(); return safeStorage.decryptString(value); }),
    copilot: account,
    ...(gcm ? { signInWithGcm: (signal: AbortSignal) => {
      requireSafeStorage();
      return signInWithGcm(gcm, signal);
    } } : {}),
    openBrowser,
    onBrowserLogin: focusWindow,
    changed: pushState,
  });
  githubAccounts = identities;
  ipcMain.handle('studio:request', async (event, input: unknown): Promise<DesktopResult> => {
    try {
      requireReviewPage(event);
      const request = parseRequest(input);
      if (!preferencesReady) { await preferenceStore.load(); preferencesReady = true; }
      switch (request.kind) {
        case 'state': break;
        case 'connect': await identities.refreshCopilot(); break;
        case 'start-login': identities.begin(request.target, request.method, request.login); break;
        case 'cancel-login': identities.cancel(); break;
        case 'reopen-login': await identities.reopen(); break;
        case 'disconnect': await identities.disconnectCopilot(); break;
        case 'follow-github': await identities.followGithub(); break;
        case 'sign-out': await identities.signOut(); break;
        case 'save-policy': await preferenceStore.savePolicy(request.enabledChecks, request.repositoryInstructions); break;
      }
      return { ok: true, state: snapshot() };
    } catch (error) {
      report(error);
      return { ok: false, error: errorMessage(error) };
    }
  });
  ipcMain.handle('studio:local-git', async (event, input: unknown): Promise<LocalGitResult> => {
    try {
      const owner = requireReviewPage(event);
      const request = parseLocalGitRequest(input);
      if (quitting) throw new Error('应用正在退出。');
      if (request.kind === 'list-tasks') return { ok: true, data: { kind: 'tasks', tasks: await localTasks.list() } };
      if (request.kind === 'cancel-prepare') {
        localTasks.cancel(request.runId);
        return { ok: true, data: { kind: 'cancel-requested' } };
      }
      const session = localGit;
      if (session.busy) throw new Error('正在读取本地 Git，请等待当前操作结束。');
      session.busy = true;
      try {
        if (request.kind === 'choose') {
          const chosen = await dialog.showOpenDialog(owner, {
            title: '选择本地 Git 工作树根目录', properties: ['openDirectory'],
          });
          if (chosen.canceled) return { ok: true, data: { kind: 'repository', repository: null } };
          const folder = chosen.filePaths[0];
          if (!folder) throw new Error('没有选中本地目录。');
          session.repository = await openLocalRepository(folder);
          delete session.active;
          return { ok: true, data: { kind: 'repository', repository: session.repository.repository } };
        }
        if (request.kind === 'create-task' || request.kind === 'prepare-task') {
          const prepared = await localTasks.prepare(request, session.repository);
          if (!prepared) return { ok: true, data: { kind: 'cancelled' } };
          session.active = { ...prepared.snapshot, id: randomUUID() };
          return { ok: true, data: { kind: 'snapshot', snapshotId: session.active.id, snapshot: prepared.snapshot.summary, task: prepared.task } };
        }
        const active = session.active;
        if (!active || request.snapshotId !== active.id) throw new Error('比较快照已更换，请打开当前快照中的文件。');
        const text = request.kind === 'diff' ? await active.diff(request.path) : await active.read(request.path, 'head');
        return { ok: true, data: { kind: request.kind, text } };
      } finally {
        session.busy = false;
      }
    } catch (error) {
      const message = errorMessage(error);
      console.error('Local Git:', message);
      return { ok: false, error: message };
    }
  });
  createWindow();
  void identities.restore().catch(report);
}).catch(report);
app.on('second-instance', focusWindow);
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0 && preferenceStore) createWindow(); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  void Promise.all([githubAccounts?.close().catch(report), localTasks?.close().catch(report)]).finally(() => app.quit());
});
