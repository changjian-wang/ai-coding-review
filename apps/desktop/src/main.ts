import { app, BrowserWindow, ipcMain, shell } from 'electron';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkDefinitions, parseRequest } from './contracts.ts';
import type { DesktopResult, DesktopState } from './contracts.ts';
import { PreferenceStore } from './preferences.ts';
import { CopilotAccount, errorMessage } from './copilot.ts';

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
const externalHosts = new Set(['github.com', 'docs.github.com', 'docs.coderabbit.ai', 'docs.devin.ai']);
async function openBrowser(url: string): Promise<void> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || !externalHosts.has(parsed.hostname) || parsed.username || parsed.password) throw new Error('已阻止非官方或不安全的外部链接。');
  await shell.openExternal(parsed.href);
}
const account = new CopilotAccount(() => {
  if (window && !window.isDestroyed() && preferencesReady) window.webContents.send('studio:state', snapshot());
});
function snapshot(): DesktopState {
  return { account: account.snapshot(), preferences: preferenceStore.snapshot(), checkDefinitions };
}
function report(error: unknown): void {
  const message = errorMessage(error);
  console.error(message);
  if (window && !window.isDestroyed()) window.webContents.send('studio:error', message);
}
function createWindow(): void {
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
  preferenceStore = new PreferenceStore(join(app.getPath('userData'), 'preferences.json'));
  try { await preferenceStore.load(); preferencesReady = true; } catch (error) { console.error('Preferences could not be loaded:', errorMessage(error)); }
  ipcMain.handle('studio:request', async (event, input: unknown): Promise<DesktopResult> => {
    try {
      if (!window || event.sender !== window.webContents) throw new Error('请求不来自可信的应用主页面。');
      const frame = event.senderFrame, mainFrame = window.webContents.mainFrame;
      if (!frame || frame.processId !== mainFrame.processId || frame.routingId !== mainFrame.routingId) throw new Error('请求不来自可信的应用主框架。');
      const frameUrl = new URL(frame.url);
      frameUrl.hash = '';
      if (frameUrl.href !== rendererUrl) throw new Error('请求不来自可信的应用主页面。');
      const request = parseRequest(input);
      if (!preferencesReady) { await preferenceStore.load(); preferencesReady = true; }
      switch (request.kind) {
        case 'state': break;
        case 'connect': await account.connect(); break;
        case 'login': await account.login(); break;
        case 'cancel-login': await account.cancelLogin(); break;
        case 'disconnect': await account.disconnect(); break;
        case 'select-model': {
          const state = account.snapshot();
          if (state.phase !== 'connected' || !state.models.some((model) => model.id === request.model && model.enabled)) throw new Error('模型不在当前账号的可用列表中，未保存选择。');
          await preferenceStore.setModel(request.model);
          break;
        }
        case 'save-policy': await preferenceStore.savePolicy(request.enabledChecks, request.repositoryInstructions); break;
      }
      return { ok: true, state: snapshot() };
    } catch (error) {
      report(error);
      return { ok: false, error: errorMessage(error) };
    }
  });
  createWindow();
}).catch(report);
app.on('second-instance', () => {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.focus();
});
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0 && preferenceStore) createWindow(); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  void account.disconnect().catch(report).finally(() => app.quit());
});
