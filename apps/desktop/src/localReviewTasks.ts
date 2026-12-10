import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { isRecord } from './contracts.ts';
import { replayLocalSnapshot } from './localGit.ts';
import type { GitSnapshot, openLocalRepository } from './localGit.ts';
import { isLocalReviewTask } from './localGitContract.ts';
import type { LocalGitRequest, LocalReviewTask } from './localGitContract.ts';

type PreparationRequest = Extract<LocalGitRequest, { kind: 'create-task' | 'prepare-task' }>;
type SelectedRepository = Awaited<ReturnType<typeof openLocalRepository>>;
type Preparation = { id: string; controller: AbortController; settling: boolean };
type Prepared = { task: LocalReviewTask; snapshot: GitSnapshot } | null;

function interruptPending(task: LocalReviewTask): LocalReviewTask {
  return task.phase === 'pending'
    ? { ...task, phase: 'interrupted', message: '上次准备未记录完成，可按原提交重新准备。' }
    : task;
}

export class LocalReviewTasks {
  private tasks: LocalReviewTask[] | undefined;
  private loading: Promise<LocalReviewTask[]> | undefined;
  private preparation: { run: Preparation; done: Promise<Prepared> } | undefined;
  private readonly path: string;

  constructor(path: string) { this.path = path; }

  async list(): Promise<LocalReviewTask[]> {
    return structuredClone(await this.load());
  }

  prepare(request: PreparationRequest, selected?: SelectedRepository): Promise<Prepared> {
    if (this.preparation) throw new Error('正在准备另一份本地快照。');
    const run = { id: request.runId, controller: new AbortController(), settling: false };
    const done = this.prepareTask(request, run, selected).finally(() => {
      this.preparation = undefined;
      this.tasks = this.tasks?.map(interruptPending);
    });
    this.preparation = { run, done };
    return done;
  }

  cancel(runId: string): void {
    const run = this.preparation?.run;
    if (!run || run.id !== runId || run.settling) throw new Error('这次快照准备已结束或不再是当前操作。');
    run.controller.abort();
  }

  async close(): Promise<void> {
    const preparation = this.preparation;
    if (preparation && !preparation.run.settling) preparation.run.controller.abort();
    await preparation?.done;
  }

  private load(): Promise<LocalReviewTask[]> {
    if (this.tasks) return Promise.resolve(this.tasks);
    this.loading ??= this.read().then((tasks) => (this.tasks = tasks)).finally(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  private async read(): Promise<LocalReviewTask[]> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
      throw new Error('无法读取本机快照任务。请检查应用数据目录的权限。', { cause: error });
    }
    const invalid = '本机快照任务存档无效，未覆盖原文件。';
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new Error(invalid, { cause: error });
    }
    if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.tasks)
      || !value.tasks.every(isLocalReviewTask) || !value.tasks.every((task) => isAbsolute(task.repository.root))
      || new Set(value.tasks.map((task) => task.id)).size !== value.tasks.length) throw new Error(invalid);
    return value.tasks.map(interruptPending);
  }

  private async save(task: LocalReviewTask): Promise<void> {
    const tasks = [task, ...(await this.load()).filter(({ id }) => id !== task.id)];
    const temporary = `${this.path}.tmp`;
    try {
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(temporary, JSON.stringify({ version: 1, tasks }, null, 2), { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, this.path);
    } catch (error) {
      throw new Error('无法保存本机快照任务。请检查应用数据目录的权限和可用空间。', { cause: error });
    }
    this.tasks = tasks;
  }

  private async prepareTask(request: PreparationRequest, run: Preparation, selected?: SelectedRepository): Promise<Prepared> {
    const tasks = await this.load();
    const { signal } = run.controller;
    let stored: LocalReviewTask | undefined;
    let snapshot: GitSnapshot;
    try {
      signal.throwIfAborted();
      let existing: LocalReviewTask | undefined;
      let pending: LocalReviewTask;
      if (request.kind === 'create-task') {
        if (!selected) throw new Error('请先通过文件夹选择器打开本地仓库。');
        const { root, name, branches } = selected.repository;
        if (!branches.includes(request.baseRef) || !branches.includes(request.headRef)) {
          throw new Error('所选基线和目标必须是这个仓库被列出的本地分支。');
        }
        const revisions = await selected.pin(request.baseRef, request.headRef, signal);
        existing = tasks.find((task) => task.repository.root === root && task.baseTipSha === revisions.baseTipSha
          && task.baseSha === revisions.baseSha && task.headSha === revisions.headSha);
        pending = { ...(existing ?? { id: randomUUID(), repository: { root, name }, ...revisions }),
          phase: 'pending', fileCount: null, message: null };
      } else {
        existing = tasks.find((task) => task.id === request.taskId);
        if (!existing) throw new Error('找不到这项本地快照任务。');
        pending = { ...existing, phase: 'pending', fileCount: null, message: null };
      }
      signal.throwIfAborted();
      await this.save(pending);
      stored = pending;
      signal.throwIfAborted();
      snapshot = await replayLocalSnapshot(pending.repository.root, pending, signal);
      signal.throwIfAborted();
    } catch (error) {
      run.settling = true;
      const cancelled = signal.aborted && (stored !== undefined || error === signal.reason);
      if (stored) {
        const message = cancelled ? '已取消快照准备，仍可按原提交重新准备。'
          : (error instanceof Error && error.message.trim().slice(0, 4096)) || '无法准备固定快照。';
        await this.save({ ...stored, phase: cancelled ? 'cancelled' : 'failed', message });
      }
      if (cancelled) return null;
      throw error;
    }
    run.settling = true;
    const task: LocalReviewTask = { ...stored, phase: 'ready', fileCount: snapshot.summary.files.length };
    await this.save(task);
    return { task, snapshot };
  }
}
