import { isRecord } from './contracts.ts';

export type SnapshotSide = 'base' | 'head';
export interface LocalRepository {
  root: string;
  name: string;
  branches: string[];
  currentBranch: string | null;
}
export interface LocalChange {
  path: string;
  status: 'added' | 'deleted' | 'renamed' | 'modified';
  previousPath?: string;
}
export interface LocalRevisions {
  baseRef: string;
  headRef: string;
  baseTipSha: string;
  baseSha: string;
  headSha: string;
}
export interface LocalSnapshot extends LocalRevisions {
  files: LocalChange[];
  headPaths: string[];
  warning: string | null;
}
export interface LocalReviewTask extends LocalRevisions {
  id: string;
  repository: Pick<LocalRepository, 'root' | 'name'>;
  phase: 'pending' | 'ready' | 'cancelled' | 'interrupted' | 'failed';
  fileCount: number | null;
  message: string | null;
}
export type LocalGitRequest =
  | { kind: 'choose' }
  | { kind: 'list-tasks' }
  | { kind: 'create-task'; runId: string; baseRef: string; headRef: string }
  | { kind: 'prepare-task'; runId: string; taskId: string }
  | { kind: 'cancel-prepare'; runId: string }
  | { kind: 'diff' | 'source'; snapshotId: string; path: string };
export type LocalGitResult = { ok: false; error: string } | { ok: true; data:
  | { kind: 'repository'; repository: LocalRepository | null }
  | { kind: 'tasks'; tasks: LocalReviewTask[] }
  | { kind: 'snapshot'; snapshotId: string; snapshot: LocalSnapshot; task: LocalReviewTask }
  | { kind: 'cancel-requested' | 'cancelled' }
  | { kind: 'diff' | 'source'; text: string }
};

const text = (item: unknown, max: number): item is string =>
  typeof item === 'string' && item.length > 0 && item.length <= max && !item.includes('\0');
const taskId = (item: unknown): item is string => typeof item === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(item);
export const commitSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function parseLocalGitRequest(value: unknown): LocalGitRequest {
  if (isRecord(value)) {
    const { kind } = value;
    if (kind === 'choose' || kind === 'list-tasks') return { kind };
    if (kind === 'create-task' && taskId(value.runId) && text(value.baseRef, 1024) && text(value.headRef, 1024)) {
      return { kind, runId: value.runId, baseRef: value.baseRef, headRef: value.headRef };
    }
    if (kind === 'prepare-task' && taskId(value.runId) && taskId(value.taskId)) return { kind, runId: value.runId, taskId: value.taskId };
    if (kind === 'cancel-prepare' && taskId(value.runId)) return { kind, runId: value.runId };
    if ((kind === 'diff' || kind === 'source') && text(value.snapshotId, 64) && text(value.path, 8192)) {
      return { kind, snapshotId: value.snapshotId, path: value.path };
    }
  }
  throw new Error('本地 Git 请求参数不正确。');
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((part: unknown) => typeof part === 'string');
}

function isRepository(value: unknown): value is LocalRepository {
  return isRecord(value) && typeof value.root === 'string' && typeof value.name === 'string'
    && strings(value.branches) && (value.currentBranch === null || typeof value.currentBranch === 'string');
}

function isRevisions(value: Record<string, unknown>): value is Record<string, unknown> & LocalRevisions {
  const sha = (item: unknown) => typeof item === 'string' && commitSha.test(item);
  return text(value.baseRef, 1024) && text(value.headRef, 1024) && sha(value.baseTipSha) && sha(value.baseSha) && sha(value.headSha);
}

export function isLocalReviewTask(value: unknown): value is LocalReviewTask {
  if (!isRecord(value) || !isRevisions(value) || !taskId(value.id) || !isRecord(value.repository)
    || !text(value.repository.root, 8192) || !text(value.repository.name, 8192)) return false;
  if (value.phase === 'ready') return value.message === null && typeof value.fileCount === 'number'
    && Number.isSafeInteger(value.fileCount) && value.fileCount >= 0;
  if (value.phase === 'pending') return value.fileCount === null && value.message === null;
  return (value.phase === 'failed' || value.phase === 'cancelled' || value.phase === 'interrupted')
    && value.fileCount === null && text(value.message, 4096);
}

function isSnapshot(value: unknown): value is LocalSnapshot {
  return isRecord(value) && isRevisions(value) && (value.warning === null || typeof value.warning === 'string') && strings(value.headPaths)
    && Array.isArray(value.files) && value.files.every((item: unknown) => isRecord(item) && typeof item.path === 'string'
      && (item.status === 'added' || item.status === 'modified' || item.status === 'deleted' || item.status === 'renamed' && typeof item.previousPath === 'string'));
}

export function parseLocalGitResult(result: unknown): LocalGitResult {
  if (isRecord(result)) {
    if (result.ok === false && typeof result.error === 'string') return { ok: false, error: result.error };
    if (result.ok === true && isRecord(result.data)) {
      const { kind, repository, snapshotId, snapshot, task, tasks, text } = result.data;
      if (kind === 'repository' && (repository === null || isRepository(repository))) return { ok: true, data: { kind, repository } };
      if (kind === 'tasks' && Array.isArray(tasks) && tasks.every(isLocalReviewTask)) return { ok: true, data: { kind, tasks } };
      if (kind === 'snapshot' && typeof snapshotId === 'string' && isSnapshot(snapshot) && isLocalReviewTask(task)
        && task.phase === 'ready' && task.fileCount === snapshot.files.length && task.baseSha === snapshot.baseSha
        && task.baseTipSha === snapshot.baseTipSha && task.headSha === snapshot.headSha
        && task.baseRef === snapshot.baseRef && task.headRef === snapshot.headRef) {
        return { ok: true, data: { kind, snapshotId, snapshot, task } };
      }
      if (kind === 'cancel-requested' || kind === 'cancelled') return { ok: true, data: { kind } };
      if ((kind === 'diff' || kind === 'source') && typeof text === 'string') return { ok: true, data: { kind, text } };
    }
  }
  throw new Error('桌面进程返回了无效的本地 Git 数据。');
}
