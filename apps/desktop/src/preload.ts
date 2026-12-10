import { contextBridge, ipcRenderer } from 'electron';
import { isRecord, parseDesktopState } from './contracts.ts';
import type { DesktopBridge, DesktopResult } from './contracts.ts';
import { parseLocalGitResult } from './localGitContract.ts';

const bridge: DesktopBridge = {
  async request(request) {
    const result: unknown = await ipcRenderer.invoke('studio:request', request);
    if (!isRecord(result)) throw new Error('桌面进程返回了无效响应。');
    if (result['ok'] === false && typeof result['error'] === 'string') return { ok: false, error: result['error'] };
    if (result['ok'] === true) return { ok: true, state: parseDesktopState(result['state']) } satisfies DesktopResult;
    throw new Error('桌面进程返回了无效响应。');
  },
  async localGit(request) {
    return parseLocalGitResult(await ipcRenderer.invoke('studio:local-git', request));
  },
  onState(handler) {
    const listener = (_event: Electron.IpcRendererEvent, state: unknown) => handler(parseDesktopState(state));
    ipcRenderer.on('studio:state', listener);
    return () => ipcRenderer.removeListener('studio:state', listener);
  },
};
contextBridge.exposeInMainWorld('reviewStudioDesktop', bridge);
ipcRenderer.on('studio:error', (_event, message: unknown) => {
  if (typeof message === 'string') window.dispatchEvent(new CustomEvent('studio-error', { detail: message }));
});
