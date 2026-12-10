import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { commitSha } from './localGitContract.ts';
import type { LocalChange, LocalRepository, LocalRevisions, LocalSnapshot, SnapshotSide } from './localGitContract.ts';
import { findPathExecutable } from './pathExecutable.ts';

const exec = promisify(execFile);
const textLimit = 256 * 1024;
const listLimit = 8 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const diffOptions = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-relative'];

class GitReadError extends Error {
  readonly exitCode: number | string | undefined;
  constructor(message: string, exitCode: number | string | undefined) {
    super(message);
    this.exitCode = exitCode;
  }
}

function decode(bytes: Buffer, purpose: string) {
  try {
    return decoder.decode(bytes);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new Error(`${purpose}不是有效的 UTF-8，未作为文本读取。`);
  }
}

function entries(text: string) {
  if (!text) return [];
  if (!text.endsWith('\0')) throw new Error('Git 返回的路径列表不完整。');
  return text.slice(0, -1).split('\0');
}

interface Blob { mode: string; sha: string }
function parseTree(text: string) {
  const files = new Map<string, Blob>();
  for (const entry of entries(text)) {
    const split = entry.indexOf('\t');
    const match = /^([0-7]{6}) (?:blob|commit) ([0-9a-f]+)$/.exec(entry.slice(0, split));
    if (!match || !commitSha.test(match[2]!) || !entry.slice(split + 1)) throw new Error('Git 返回了不完整的快照树条目。');
    files.set(entry.slice(split + 1), { mode: match[1]!, sha: match[2]! });
  }
  return files;
}

function parseChanges(text: string) {
  const tokens = entries(text);
  const changes: LocalChange[] = [];
  for (let i = 0; i < tokens.length;) {
    const change = tokens[i++], path = tokens[i++];
    if (!path) throw new Error('Git 返回了不完整的变更路径。');
    if (/^R\d{1,3}$/.test(change ?? '')) {
      const newPath = tokens[i++];
      if (!newPath) throw new Error('Git 未返回改名后的路径。');
      changes.push({ status: 'renamed', path: newPath, previousPath: path });
    } else if (change === 'A' || change === 'D' || change === 'M' || change === 'T') {
      changes.push({ status: change === 'A' ? 'added' : change === 'D' ? 'deleted' : 'modified', path });
    } else {
      throw new Error('Git 返回了此版本不支持的变更状态。');
    }
  }
  return changes;
}

function oneSidedDiff(text: string, added: boolean) {
  if (!text) return '';
  const lines = text.split('\n');
  const terminated = text.endsWith('\n');
  if (terminated) lines.pop();
  const range = `1,${lines.length}`;
  const header = added ? `@@ -0,0 +${range} @@` : `@@ -${range} +0,0 @@`;
  return [header, ...lines.map((line) => (added ? '+' : '-') + line),
    ...(terminated ? [] : ['\\ No newline at end of file'])].join('\n');
}

export interface GitSnapshot {
  summary: LocalSnapshot;
  read(path: string, side: SnapshotSide): Promise<string>;
  diff(path: string): Promise<string>;
}

async function openGitWorktree(root: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const foundGit = await findPathExecutable('git', root);
  if (!foundGit) throw new Error('找不到 Git。请安装 Git 并将可执行文件加入 PATH。');
  const executable = foundGit;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const noConfig = process.platform === 'win32' ? 'NUL' : '/dev/null';
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: noConfig, GIT_GRAFT_FILE: noConfig,
    GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_ATTR_NOSYSTEM: '1',
  });
  async function git(args: string[], purpose: string, maxBuffer = listLimit, abort?: AbortSignal) {
    abort?.throwIfAborted();
    try {
      return await exec(executable, ['--no-pager', '--no-optional-locks', '--no-replace-objects', '--no-lazy-fetch',
        '-c', 'core.fsmonitor=false', '-c', 'advice.graftFileDeprecated=false', '-c', 'diff.suppressBlankEmpty=false', ...args],
      { cwd: root, env, windowsHide: true, encoding: 'buffer', timeout: 15_000, maxBuffer, ...(abort ? { signal: abort } : {}) });
    } catch (error) {
      abort?.throwIfAborted();
      const code = typeof error === 'object' && error !== null && 'code' in error
        && (typeof error.code === 'number' || typeof error.code === 'string') ? error.code : undefined;
      const detail = code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? '数据超过读取上限。'
        : typeof error === 'object' && error !== null && 'killed' in error && error.killed ? '读取超时。'
          : 'Git 无法读取所需的本地数据。请确认权限和对象是否齐全。';
      throw new GitReadError(`${purpose}：${detail}`, code);
    }
  }
  async function text(args: string[], purpose: string, abort?: AbortSignal) {
    return decode((await git(args, purpose, listLimit, abort)).stdout, purpose);
  }
  const location = await text(['rev-parse', '--is-inside-work-tree', '--show-prefix'], '检查 Git 工作树', signal);
  if (location.replace(/\r\n/g, '\n') !== 'true\n\n') throw new Error('请选择本地 Git 工作树的根目录。');

  async function branches(abort?: AbortSignal) {
    const lines = await text(['for-each-ref', '--format=%(HEAD)%00%(refname:strip=2)%00%(objectname)', 'refs/heads/'], '读取本地分支', abort);
    const refs = new Map<string, string>();
    let currentBranch: string | null = null;
    for (const line of lines.split(/\r?\n/).filter(Boolean)) {
      const [marker, name, sha, ...extra] = line.split('\0');
      if (!name || !sha || extra.length || !commitSha.test(sha)) throw new Error('Git 返回了不完整的分支信息。');
      refs.set(name, sha);
      if (marker === '*') currentBranch = name;
    }
    return { refs, currentBranch };
  }
  async function requireCommit(sha: string, purpose: string, abort?: AbortSignal) {
    if (!commitSha.test(sha)) throw new Error('固定提交 ID 无效。');
    const actual = (await text(['rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`], purpose, abort)).trim();
    if (actual !== sha) throw new Error('所选对象不是明确的提交。');
    return actual;
  }
  async function requireFullHistory(abort?: AbortSignal) {
    if ((await text(['rev-parse', '--is-shallow-repository'], '确认本地历史深度', abort)).trim() !== 'false') {
      throw new Error('此版本不在浅克隆中推断共同祖先。请使用历史完整的本地仓库。');
    }
  }
  async function commonBase(baseTipSha: string, headSha: string, abort?: AbortSignal) {
    if (baseTipSha === headSha) throw new Error('基线和目标是同一提交，没有可比较的变更。');
    let ancestors: string[];
    try {
      ancestors = (await text(['merge-base', '--all', baseTipSha, headSha], '读取共同祖先', abort)).trim().split(/\r?\n/);
    } catch (error) {
      if (error instanceof GitReadError && error.exitCode === 1) throw new Error('两个分支没有可读的共同祖先，无法比较。');
      throw error;
    }
    const baseSha = ancestors[0];
    if (ancestors.length !== 1 || !baseSha || !commitSha.test(baseSha)) throw new Error('无法确定唯一的共同祖先，未自动选择基线。');
    return baseSha;
  }
  async function pin(baseRef: string, headRef: string, abort?: AbortSignal): Promise<LocalRevisions> {
    await requireFullHistory(abort);
    const { refs } = await branches(abort);
    function pinRef(ref: string) {
      const expected = refs.get(ref) ?? ref;
      if (!commitSha.test(expected)) throw new Error(`本地分支不存在：${ref}。请重新选择仓库并核对分支。`);
      return requireCommit(expected, '固定提交', abort);
    }
    const [baseTipSha, headSha] = await Promise.all([pinRef(baseRef), pinRef(headRef)]);
    return { baseRef, headRef, baseTipSha, baseSha: await commonBase(baseTipSha, headSha, abort), headSha };
  }

  async function materialize(revisions: LocalRevisions, abort?: AbortSignal): Promise<GitSnapshot> {
    const { baseRef, headRef, baseTipSha, baseSha, headSha } = revisions;
    const [changes, baseTree, headTree] = await Promise.all([
      git([`--attr-source=${headSha}`, 'diff', ...diffOptions, '--ignore-submodules=none', '--find-renames=50%', '-l500',
        '--name-status', '-z', baseSha, headSha, '--'], '读取变更清单', listLimit, abort),
      text(['ls-tree', '-r', '-z', '--full-tree', baseSha], '读取基线快照树', abort),
      text(['ls-tree', '-r', '-z', '--full-tree', headSha], '读取目标快照树', abort),
    ]);
    const files = parseChanges(decode(changes.stdout, '变更清单'));
    const trees = { base: parseTree(baseTree), head: parseTree(headTree) };
    const summary: LocalSnapshot = {
      baseRef, headRef, baseTipSha, baseSha, headSha, files, headPaths: [...trees.head.keys()],
      warning: changes.stderr.length ? 'Git 对变更清单发出了警告；部分改名可能显示为新增和删除。' : null,
    };

    async function read(path: string, side: SnapshotSide) {
      const blob = trees[side].get(path);
      if (!blob) throw new Error('所选文件不在请求的提交快照中。');
      if (blob.mode !== '100644' && blob.mode !== '100755') throw new Error('此版本不读取快照中的符号链接或子模块。');
      const label = side === 'head' ? '目标源码' : '基线源码';
      const data = decode((await git(['cat-file', 'blob', blob.sha], `读取${label}（上限 256 KiB）`, textLimit)).stdout, label);
      if (data.includes('\0')) throw new Error(`${label}是二进制文件，未作为文本读取。`);
      return data;
    }
    async function diff(path: string) {
      const file = files.find((item) => item.path === path);
      if (!file) throw new Error('所选文件不在固定快照的变更清单中。');
      const previous = file.previousPath ?? path;
      if (file.status === 'added') return oneSidedDiff(await read(path, 'head'), true);
      if (file.status === 'deleted') return oneSidedDiff(await read(previous, 'base'), false);
      await Promise.all([read(previous, 'base'), read(path, 'head')]);
      const before = trees.base.get(previous)!, after = trees.head.get(path)!;
      if (before.sha === after.sha) return '';
      const patch = await text(['diff', ...diffOptions, '--text', '--no-renames', '--unified=3', '--diff-algorithm=myers',
        '--no-indent-heuristic', '--inter-hunk-context=0', '--output-indicator-new=+', '--output-indicator-old=-',
        '--output-indicator-context= ', before.sha, after.sha], '计算固定快照的文本 Diff');
      const hunk = patch.indexOf('\n@@ ');
      if (hunk < 0) throw new Error('提交内容不同，但 Git 没有返回可定位的 Diff。');
      return patch.slice(hunk + 1);
    }
    return { summary, read, diff };
  }
  async function replay(revisions: LocalRevisions, abort?: AbortSignal): Promise<GitSnapshot> {
    const { baseTipSha, baseSha, headSha } = revisions;
    await Promise.all([requireFullHistory(abort), ...[...new Set([baseTipSha, baseSha, headSha])]
      .map((sha) => requireCommit(sha, `读取固定提交 ${sha.slice(0, 12)}`, abort))]);
    if (await commonBase(baseTipSha, headSha, abort) !== baseSha) {
      throw new Error('固定提交的共同祖先与任务记录不符，未更换比较范围。');
    }
    return materialize(revisions, abort);
  }
  return { branches, pin, replay, async compare(baseRef: string, headRef: string) { return materialize(await pin(baseRef, headRef)); } };
}

export async function openLocalRepository(folder: string) {
  const root = await realpath(folder);
  const { branches, pin, compare } = await openGitWorktree(root);
  const { refs, currentBranch } = await branches();
  const repository: LocalRepository = { root, name: basename(root) || root, branches: [...refs.keys()], currentBranch };
  return { repository, pin, compare };
}

export async function replayLocalSnapshot(folder: string, revisions: LocalRevisions, signal: AbortSignal): Promise<GitSnapshot> {
  signal.throwIfAborted();
  const root = await realpath(folder).catch((error: unknown) => {
    throw new Error('无法打开原仓库路径。请确认仓库仍在原位置且有读取权限。', { cause: error });
  });
  if (root !== folder) throw new Error('原仓库路径指向的位置已改变，未读取其他仓库。');
  return (await openGitWorktree(root, signal)).replay(revisions, signal);
}
