import { openLocalRepository } from '../../apps/desktop/src/localGit';
import type { GitSnapshot } from '../../apps/desktop/src/localGit';
import type { SnapshotSide } from '../../apps/desktop/src/localGitContract';
import { BUSINESS_REVIEW_LIMITS, businessHash } from '../../src/review/businessReview';

type InputRead = { path: string; side: SnapshotSide; role: 'change' | 'evidence' };
type InputCoverage = InputRead & (
  { status: 'read'; bytes: number; lines: number; hash: string }
  | { status: 'failed' | 'limited'; reason: string }
);

export async function checkGitInput(source: GitSnapshot, related: readonly string[]) {
  const { files, baseSha, baseTipSha, headSha, baseRef, headRef, warning } = source.summary;
  const coverage: InputCoverage[] = [];
  async function read(entry: InputRead, limit?: string) {
    if (limit) { coverage.push({ ...entry, status: 'limited', reason: limit }); return; }
    try {
      const content = await source.read(entry.path, entry.side);
      coverage.push({ ...entry, status: 'read', bytes: Buffer.byteLength(content),
        lines: content ? content.split('\n').length - Number(content.endsWith('\n')) : 0, hash: businessHash(content) });
    } catch (error) {
      coverage.push({ ...entry, status: 'failed', reason: error instanceof Error ? error.message : String(error) });
    }
  }
  for (const [index, file] of files.entries()) {
    const limit = index >= BUSINESS_REVIEW_LIMITS.files ? '超过变更文件读取预算，未读取。' : undefined;
    if (file.status !== 'added') await read({ path: file.previousPath ?? file.path, side: 'base', role: 'change' }, limit);
    if (file.status !== 'deleted') await read({ path: file.path, side: 'head', role: 'change' }, limit);
  }
  const alreadyRead = new Set(coverage.filter((entry) => entry.side === 'head' && entry.status === 'read').map((entry) => entry.path));
  for (const [index, path] of [...new Set(related)].filter((item) => !alreadyRead.has(item)).entries()) {
    await read({ path, side: 'head', role: 'evidence' }, index >= BUSINESS_REVIEW_LIMITS.relatedFiles ? '超过关联证据读取预算，未读取。' : undefined);
  }
  const readSides = coverage.filter((entry) => entry.status === 'read').length;
  return {
    version: 1, mode: 'git-input-only', outboundModelRequests: 0, analysis: 'not-run',
    status: warning || readSides !== coverage.length ? 'partial' : 'input-read',
    snapshot: { baseRef, headRef, baseTipSha, baseSha, headSha, changedFiles: files.length },
    warning, readSides, totalSides: coverage.length, coverage,
  };
}

export async function runGitInput(args: readonly string[], json: boolean) {
  const [folder, base, head, ...rest] = args;
  if (!folder || !base || !head || rest.length % 2 || rest.some((item, index) => index % 2 ? !item : item !== '--evidence')) {
    throw new Error('用法：npm run eval:review -- --git <仓库根目录> <基线分支或完整提交> <目标分支或完整提交> [--evidence <Git 文件路径>] [--json]');
  }
  const source = await (await openLocalRepository(folder)).compare(base, head);
  const related = rest.filter((_item, index) => index % 2 === 1)
    .map((path) => process.platform === 'win32' ? path.replace(/\\/g, '/') : path);
  const report = await checkGitInput(source, related);
  if (json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log('本地 Git 输入检查（未运行审查，未调用模型）');
    console.log(`基线分支顶点 ${report.snapshot.baseTipSha}\n实际比较基点 ${report.snapshot.baseSha}\n目标提交       ${report.snapshot.headSha}`);
    console.log(`${report.snapshot.changedFiles} 个变更，读取 ${report.readSides}/${report.totalSides} 个文件侧：${report.status === 'partial' ? '读取受限' : '输入读取完成'}`);
    if (report.warning) console.log(report.warning);
    console.table(report.coverage.map(({ path, side, role, status, ...detail }) => ({
      路径: path, 快照: side, 用途: role, 读取: status, 说明: 'reason' in detail ? detail.reason : `${detail.lines} 行`,
    })));
  }
  if (report.status === 'partial') process.exitCode = 1;
}
