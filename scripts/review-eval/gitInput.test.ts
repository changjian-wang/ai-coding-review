import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import * as localGit from '../../apps/desktop/src/localGit';
import { parseLocalGitRequest } from '../../apps/desktop/src/localGitContract';
import { LocalReviewTasks } from '../../apps/desktop/src/localReviewTasks';
import { checkGitInput } from './gitInput';

const exec = promisify(execFile);
const { openLocalRepository } = localGit;
const createTask = () => ({ kind: 'create-task' as const, runId: randomUUID(), baseRef: 'main', headRef: 'feature/read-only' });
const prepareTask = (taskId: string) => ({ kind: 'prepare-task' as const, runId: randomUUID(), taskId });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('local Git snapshots in desktop and offline evaluation', () => {
  let repo: string;
  let userData: string;
  let ancestor: string;
  let baseTip: string;
  let head: string;
  const git = async (...args: string[]) => (await exec('git', args, { cwd: repo, windowsHide: true })).stdout.trim();
  const add = (path: string, content: string | Buffer) => writeFile(join(repo, path), content);
  const commit = async (message: string) => {
    await git('add', '-A');
    await git('-c', 'user.name=Review Evaluation', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };

  beforeAll(async () => {
    repo = await mkdtemp(join(tmpdir(), 'review-studio-git-'));
    userData = await mkdtemp(join(tmpdir(), 'review-studio-tasks-'));
    await git('init', '-q', '--initial-branch=main');
    await git('config', 'core.autocrlf', 'false');
    await mkdir(join(repo, 'src'));
    await add('src/value.ts', 'const before = 1;\n\nexport const value = "ancestor";\n');
    await add('src/helper.ts', 'export const helper = "fixed upstream evidence";\n');
    await add('src/[original].ts', 'export const unchanged = "same after rename";\n');
    await add('remove.txt', 'remove me');
    ancestor = await commit('base');
    await git('switch', '-qc', 'feature/read-only');
    await add('src/value.ts', 'const before = 1;\n\nexport const value = "feature";\n');
    await rename(join(repo, 'src', '[original].ts'), join(repo, 'src', '[新名].ts'));
    await unlink(join(repo, 'remove.txt'));
    await add('new file.txt', 'line one\nline two\n');
    await add('binary.dat', Buffer.from([0, 1, 2]));
    await add('large.txt', 'a'.repeat(256 * 1024 + 1));
    head = await commit('feature');
    await git('switch', '-q', 'main');
    await add('src/value.ts', 'export const value = "changed only on base";\n');
    baseTip = await commit('base advances after feature fork');
    await add('src/value.ts', 'unsaved working tree content\n');
    await add('src/helper.ts', 'unsaved helper\n');
    await add('untracked.txt', 'not committed');
  }, 25_000);

  afterAll(async () => {
    if (repo) await rm(repo, { recursive: true, force: true });
    if (userData) await rm(userData, { recursive: true, force: true });
  });

  it('pins the actual merge base, preserves rename and deletion, and does not read or change dirty files', async () => {
    const root = await openLocalRepository(repo);
    expect(root.repository).toMatchObject({ branches: ['feature/read-only', 'main'], currentBranch: 'main' });
    const snapshot = await root.compare('main', 'feature/read-only');
    expect(snapshot.summary).toMatchObject({ baseTipSha: baseTip, baseSha: ancestor, headSha: head, warning: null });
    expect(snapshot.summary.files).toHaveLength(6);
    expect(snapshot.summary.files).toContainEqual({ path: 'src/[新名].ts', previousPath: 'src/[original].ts', status: 'renamed' });
    expect(snapshot.summary.files).toContainEqual({ path: 'remove.txt', status: 'deleted' });
    expect(await snapshot.diff('src/value.ts')).toMatch(/^@@ -1,3 \+1,3 @@\n const before = 1;\n \n-export const value = "ancestor";\n\+export const value = "feature";\n$/);
    expect(await snapshot.diff('src/[新名].ts')).toBe('');
    expect(await snapshot.diff('remove.txt')).toBe('@@ -1,1 +0,0 @@\n-remove me\n\\ No newline at end of file');
    expect(await snapshot.diff('new file.txt')).toBe('@@ -0,0 +1,2 @@\n+line one\n+line two');
    expect(snapshot.summary.headPaths).not.toContain('untracked.txt');
    expect(await snapshot.read('src/helper.ts', 'head')).toBe('export const helper = "fixed upstream evidence";\n');
    expect(await git('branch', '--show-current')).toBe('main');
    expect(await readFile(join(repo, 'src', 'helper.ts'), 'utf8')).toBe('unsaved helper\n');
    expect(await git('stash', 'list')).toBe('');
  });

  it('replays a frozen comparison even after branch movement and reports partial input instead of findings', async () => {
    const root = await openLocalRepository(repo);
    const snapshot = await root.compare('main', 'feature/read-only');
    await git('branch', '-f', 'feature/read-only', 'main');
    try {
      expect(await snapshot.read('src/value.ts', 'head')).toContain('"feature"');
      await expect(root.compare('main', 'feature/read-only')).rejects.toThrow(/同一提交/);
      const replay = await root.compare(baseTip, head);
      const report = await checkGitInput(replay, ['src/helper.ts', '../out-of-scope.ts']);
      expect(report).toMatchObject({ mode: 'git-input-only', outboundModelRequests: 0, analysis: 'not-run',
        status: 'partial', readSides: 7, totalSides: 10, snapshot: { baseSha: ancestor, headSha: head } });
      expect(report.coverage).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: 'src/[original].ts', side: 'base', status: 'read' }),
        expect.objectContaining({ path: 'src/[新名].ts', side: 'head', status: 'read' }),
        expect.objectContaining({ path: 'remove.txt', side: 'base', status: 'read' }),
        expect.objectContaining({ path: 'binary.dat', status: 'failed', reason: expect.stringMatching(/二进制/) }),
        expect.objectContaining({ path: 'large.txt', status: 'failed', reason: expect.stringMatching(/超过读取上限/) }),
        expect.objectContaining({ path: 'src/helper.ts', side: 'head', role: 'evidence', lines: 1, status: 'read' }),
        expect.objectContaining({ path: '../out-of-scope.ts', status: 'failed' }),
      ]));
      expect(JSON.stringify(report)).not.toContain('fixed upstream evidence');
      expect(report).not.toHaveProperty('findings');
    } finally {
      await git('branch', '-f', 'feature/read-only', head);
    }
  }, 20_000);

  it('requires the selected worktree root and does not accept a renderer-supplied repository path', async () => {
    await expect(openLocalRepository(join(repo, 'src'))).rejects.toThrow(/根目录/);
    const root = await openLocalRepository(repo);
    await expect(root.compare('main', '--help')).rejects.toThrow(/分支不存在/);
    const snapshot = await root.compare(baseTip, head);
    await expect(snapshot.read('../untracked.txt', 'head')).rejects.toThrow(/快照中/);
    await expect(snapshot.diff('src/helper.ts')).rejects.toThrow(/变更清单/);
    expect(parseLocalGitRequest({ kind: 'choose', folder: repo })).toEqual({ kind: 'choose' });
    const restore = prepareTask(randomUUID());
    expect(parseLocalGitRequest({ ...restore, folder: repo, headSha: head })).toEqual(restore);
    expect(() => parseLocalGitRequest({ kind: 'source', path: 'src/helper.ts' })).toThrow(/参数/);
  });

  it('saves only frozen task metadata, reuses the same comparison, and reopens after the branch is deleted', async () => {
    const path = join(userData, 'restore.json');
    const store = new LocalReviewTasks(path);
    const root = await openLocalRepository(repo);
    const created = await store.prepare(createTask(), root);
    if (!created) throw new Error('Expected a prepared snapshot.');
    expect(created.task).toMatchObject({ phase: 'ready', fileCount: 6, baseTipSha: baseTip, baseSha: ancestor, headSha: head });
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ version: 1, tasks: [created.task] });
    expect((await store.prepare(createTask(), root))?.task.id).toBe(created.task.id);
    await git('branch', '-D', 'feature/read-only');
    try {
      const before = await git('status', '--porcelain');
      const refs = await git('show-ref');
      const restarted = new LocalReviewTasks(path);
      expect(await restarted.list()).toEqual([created.task]);
      const restored = await restarted.prepare(prepareTask(created.task.id));
      expect(restored?.task).toEqual(created.task);
      expect(await restored?.snapshot.diff('src/value.ts')).toContain('+export const value = "feature";');
      expect(await git('status', '--porcelain')).toBe(before);
      expect(await git('show-ref')).toBe(refs);
    } finally {
      await git('branch', 'feature/read-only', head);
    }
  }, 20_000);

  it('records a failure for a missing frozen object instead of switching to a moved branch', async () => {
    const path = join(userData, 'missing.json');
    const store = new LocalReviewTasks(path);
    const root = await openLocalRepository(repo);
    const created = await store.prepare(createTask(), root);
    if (!created) throw new Error('Expected a prepared snapshot.');
    const object = join(repo, '.git', 'objects', head.slice(0, 2), head.slice(2));
    const backup = join(userData, 'head-object');
    await git('branch', '-f', 'feature/read-only', 'main');
    try {
      await rename(object, backup);
      try {
        await expect(store.prepare(prepareTask(created.task.id))).rejects.toThrow(`读取固定提交 ${head.slice(0, 12)}`);
        expect(await new LocalReviewTasks(path).list()).toEqual([
          expect.objectContaining({ id: created.task.id, headSha: head, baseSha: ancestor, phase: 'failed', fileCount: null,
            message: expect.stringContaining(head.slice(0, 12)) }),
        ]);
      } finally {
        await rename(backup, object);
      }
    } finally {
      await git('branch', '-f', 'feature/read-only', head);
    }
  }, 20_000);

  it('keeps the frozen range after interruption and does not let a late result overwrite cancellation', async () => {
    const path = join(userData, 'cancel.json');
    const store = new LocalReviewTasks(path);
    const root = await openLocalRepository(repo);
    const first = createTask();
    const beforePin = store.prepare(first, root);
    store.cancel(first.runId);
    await expect(beforePin).resolves.toBeNull();
    expect(await store.list()).toEqual([]);

    const snapshot = await root.compare('main', 'feature/read-only');
    const entered = deferred<AbortSignal>();
    const finish = deferred<typeof snapshot>();
    const replay = vi.spyOn(localGit, 'replayLocalSnapshot').mockImplementationOnce(async (_folder, _revisions, signal) => {
      entered.resolve(signal);
      return finish.promise;
    });
    const request = createTask();
    const running = store.prepare(request, root);
    try {
      const signal = await Promise.race([entered.promise, running.then(() => { throw new Error('Preparation ended before replay.'); })]);
      const [pending] = await store.list();
      expect(pending).toMatchObject({ phase: 'pending', baseSha: ancestor, headSha: head });
      expect(await new LocalReviewTasks(path).list()).toEqual([
        expect.objectContaining({ id: pending!.id, phase: 'interrupted', headSha: head, fileCount: null }),
      ]);
      expect(() => store.cancel(first.runId)).toThrow(/不再是当前操作/);
      expect(signal.aborted).toBe(false);
      store.cancel(request.runId);
      expect(signal.aborted).toBe(true);
      finish.resolve(snapshot);
      await expect(running).resolves.toBeNull();
      const reopened = new LocalReviewTasks(path);
      expect(await reopened.list()).toEqual([
        expect.objectContaining({ id: pending!.id, phase: 'cancelled', headSha: head, fileCount: null }),
      ]);
      expect((await reopened.prepare(prepareTask(pending!.id)))?.task).toMatchObject({ id: pending!.id, headSha: head, phase: 'ready' });
    } finally {
      finish.resolve(snapshot);
      await Promise.allSettled([running]);
      replay.mockRestore();
    }
  }, 20_000);
});
