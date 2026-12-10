import { CancellationTokenSource } from 'vscode';
import { businessBaseline, businessBlockers, businessHash, businessList, businessRecord, coverageComplete } from '../../src/review/businessReview';
import type { BusinessEvidence, BusinessModelPhase } from '../../src/review/businessReview';
import { runBusinessReview } from '../../src/review/businessReviewEngine';
import type { ReviewFile, ReviewSet } from '../../src/scope/types';
import { fixtures, ruleIds } from './fixtures';
import type { ReviewInput, RuleId, RuleState, Snapshot, Topology, Truth } from './fixtures';
import { diffCandidates, replay } from './replay';
import type { RuleStates } from './replay';
import { runGitInput } from './gitInput';

function snapshotHash(snapshot: Snapshot): string {
  return businessHash(JSON.stringify(Object.keys(snapshot).sort().map((path) => [path, snapshot[path]])));
}

function changedFiles(input: ReviewInput): ReviewFile[] {
  return [...new Set([...Object.keys(input.base), ...Object.keys(input.head)])].sort().flatMap((path) => {
    if (input.head[path] === input.base[path]) return [];
    return [{ path, status: !Object.hasOwn(input.base, path) ? 'added' : !Object.hasOwn(input.head, path) ? 'deleted' : 'modified' }];
  });
}

export function inspectApplicability(input: ReviewInput, files = changedFiles(input)) {
  const deployment = input.deployment;
  const topology: Topology = !deployment || !deployment.workloads.length ? 'unknown'
    : deployment.internalEdges.length ? 'cross-workload' : deployment.workloads.length === 1 ? 'single-workload' : 'separate-workloads';
  const changed = new Set(files.map((file) => file.path));
  const rules = ruleIds.map((id) => {
    const declared = deployment?.scope[id];
    const paths = declared?.filter((path) => changed.has(path)) ?? [];
    const state: RuleState = !deployment ? 'unknown' : paths.length ? 'enabled' : 'not-applicable';
    const reason = !deployment ? '没有部署声明；保留证据探索，不据此关闭规则。'
      : paths.length ? '变更命中部署声明中的能力路径。'
        : declared ? '已声明的能力路径未被这次变更触及。' : '完整的样本部署声明未包含该能力。';
    return { id, state, reason, paths, source: deployment?.source ?? null };
  });
  return { topology, rules };
}

function changeEvidence(file: ReviewFile, input: ReviewInput): BusinessEvidence[] {
  const before = Object.hasOwn(input.base, file.path) ? input.base[file.path] : '';
  const after = Object.hasOwn(input.head, file.path) ? input.head[file.path] : '';
  if (input.unreadableHead?.includes(file.path) || !after) return [];
  const oldLines = before.split('\n'), newLines = after.split('\n');
  let prefix = 0, suffix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix &&
    oldLines[oldLines.length - suffix - 1] === newLines[newLines.length - suffix - 1]) suffix++;
  const text = newLines.slice(prefix, newLines.length - suffix).join('\n');
  if (!text.trim()) return [];
  const start = prefix ? newLines.slice(0, prefix).join('\n').length + 1 : 0;
  return [{ id: `diff:${file.path}`, path: file.path, kind: 'code', side: 'head', sourceHash: businessHash(after),
    text, start, end: start + text.length, line: prefix + 1 }];
}

type Reviewer = (phase: BusinessModelPhase, payload: unknown, rules: RuleStates) => unknown;

export async function runOfflineCase(id: string, input: ReviewInput, reviewer: Reviewer = replay) {
  const files = changedFiles(input);
  if (!files.length) throw new Error(`${id}: 样本必须包含至少一个变更。`);
  const base = snapshotHash(input.base), head = snapshotHash(input.head);
  const set: ReviewSet = {
    scopeId: businessHash(`${base}:${head}`), label: '合成变更', repositoryIdentity: 'fixture/review-eval',
    headSha: head, comparison: { baseSha: base, headSha: head }, files,
  };
  const applicability = inspectApplicability(input, files);
  const rules: Record<RuleId, RuleState> = { 'payment-replay': 'unknown', 'queue-handoff': 'unknown', 'round-at-total': 'unknown' };
  for (const rule of applicability.rules) rules[rule.id] = rule.state;
  const baseline = diffCandidates(files.flatMap((file) => changeEvidence(file, input)), rules);
  const discoveryInputs: Array<{ path: string; text: string }[]> = [];
  const cancellation = new CancellationTokenSource();
  try {
    const run = await runBusinessReview(set, businessBaseline('review-eval', set), {
      modelId: 'offline-scripted',
      inputVersion: businessHash(JSON.stringify([applicability, input.links, input.unreadableHead])),
      token: cancellation.token, now: Date.now, cancel: () => cancellation.cancel(), isCurrent: () => true,
      fits: async (_phase, payload) => JSON.stringify(payload).length <= 32_000,
      resolve: async (request) => [...(input.links?.[request.file] ?? [])],
      read: async (path, side) => {
        const snapshot = input[side];
        if (!Object.hasOwn(snapshot, path) || side === 'head' && input.unreadableHead?.includes(path)) {
          throw new Error(`${side}:${path} 不在可读的合成证据范围内。`);
        }
        return snapshot[path];
      },
      request: async (phase, payload) => {
        if (phase === 'discover' || phase === 'global') {
          discoveryInputs.push(businessList(businessRecord(payload).evidence, 256).flatMap((item) => {
            const { path, text, side } = businessRecord(item);
            return side === 'head' && typeof path === 'string' && typeof text === 'string' ? [{ path, text }] : [];
          }));
        }
        return reviewer(phase, payload, rules);
      },
      update: async () => {},
    });
    return {
      id, snapshots: { base, head }, applicability, baseline, run, discoveryInputs,
      covered: run.coverage.filter(coverageComplete).length,
      scopeSides: run.coverage.length,
      blockers: businessBlockers(run),
    };
  } finally {
    cancellation.dispose();
  }
}

type Observation = Awaited<ReturnType<typeof runOfflineCase>>;

export function scoreCase(observation: Observation, truth: Truth) {
  const { run, baseline, applicability } = observation;
  const expected = new Set<string>(truth.defects.map(({ root }) => root));
  const matched = (roots: Iterable<string>) => {
    const unique = [...new Set(roots)];
    return { hits: unique.filter((root) => expected.has(root)).length, extra: unique.filter((root) => !expected.has(root)).length };
  };
  const candidates = new Set(run.candidates.map((item) => item.cause));
  const formal = run.findings.filter((item) => item.status === 'confirmed');
  const confirmed = new Set(formal.map((item) => item.cause));
  const evidenced = new Set(truth.defects.filter(({ root, evidence }) => formal.some((item) =>
    item.cause === root && evidence.every(({ path, quote }) => item.evidence.some((cite) =>
      cite.side === 'head' && cite.path === path && cite.quote.includes(quote),
    )),
  )).map(({ root }) => root));
  const unresolved = new Set(run.findings.filter((item) => item.status === 'unresolved').map((item) => item.cause));
  const dismissed = new Set(run.findings.filter((item) => item.status === 'dismissed').map((item) => item.cause));
  const states = new Map(applicability.rules.map(({ id, state }) => [id, state]));
  const misses = truth.defects.filter(({ root }) => !evidenced.has(root)).map(({ root, evidence }) => ({
    root,
    stage: states.get(root) === 'not-applicable' ? 'applicability' : candidates.has(root) ? 'verification'
      : observation.discoveryInputs.some((batch) => evidence.every((ref) =>
        batch.some((source) => source.path === ref.path && source.text.includes(ref.quote)))) ? 'discovery' : 'evidence',
  }));
  const expectedHigh = truth.defects.filter(({ severity }) => severity === 'high');
  const ruleMismatches = applicability.rules.filter(({ id, state }) => truth.rules[id] !== undefined && truth.rules[id] !== state).map(({ id }) => id);
  const expectedQuestions = new Set<string>(truth.questions);
  return {
    diff: matched(baseline.map(({ root }) => root)), chain: matched(candidates),
    final: { hits: evidenced.size, extra: confirmed.size - evidenced.size },
    confirmed: [...confirmed], dismissed: [...dismissed], unresolved: [...unresolved], misses, ruleMismatches,
    expectedDefects: expected.size, expectedHigh: expectedHigh.length,
    highHits: expectedHigh.filter(({ root }) => evidenced.has(root)).length,
    missingQuestions: truth.questions.filter((root) => !unresolved.has(root)),
    extraQuestions: [...unresolved].filter((root) => !expectedQuestions.has(root)),
  };
}

export async function evaluateOffline() {
  const rows = await Promise.all(fixtures.map(async ({ id, family, input, truth }) => {
    const observation = await runOfflineCase(id, input);
    const score = scoreCase(observation, truth);
    const { run, applicability, snapshots, covered, scopeSides, blockers } = observation;
    const status = truth.partial ? 'partial' : 'completed';
    const differs = run.status !== status || score.misses.length || score.final.extra || score.ruleMismatches.length
      || score.missingQuestions.length || score.extraQuestions.length || truth.topology && truth.topology !== applicability.topology;
    return {
      id, family, snapshots, applicability, score, status: run.status, covered, scopeSides, blockers,
      simulatedRequests: run.calls,
      coverage: run.coverage.map(({ path, side, status, error }) => ({ path, side, status, error })),
      evidenceRequests: run.requests,
      findings: run.findings,
      errors: run.errors,
      limitations: run.limitations,
      differs: !!differs,
    };
  }));
  const cases = rows.map(({ differs: _differs, ...item }) => item);
  const regressions = rows.flatMap((item) => item.differs ? [`${item.id}: 结论、覆盖或规则选择不符合标注。`] : []);
  const sum = (metric: (entry: (typeof cases)[number]) => number) => cases.reduce((total, entry) => total + metric(entry), 0);
  return {
    version: 1,
    mode: 'offline-scripted',
    outboundModelRequests: 0,
    summary: {
      cases: cases.length, expectedDefects: sum((item) => item.score.expectedDefects),
      expectedHigh: sum((item) => item.score.expectedHigh), highHits: sum((item) => item.score.highHits),
      diffHits: sum((item) => item.score.diff.hits), diffExtras: sum((item) => item.score.diff.extra),
      chainHits: sum((item) => item.score.chain.hits), chainExtras: sum((item) => item.score.chain.extra),
      confirmedHits: sum((item) => item.score.final.hits), falseConfirmations: sum((item) => item.score.final.extra),
      unresolved: sum((item) => item.score.unresolved.length), partiallyReviewed: cases.filter((item) => item.status === 'partial').length,
    },
    cases, regressions,
  };
}

export async function main(args: readonly string[]) {
  const json = args[0] === '--json' || args.at(-1) === '--json';
  const command = args[0] === '--json' ? args.slice(1) : json ? args.slice(0, -1) : args;
  if (command[0] === '--git') return runGitInput(command.slice(1), json);
  if (command.length) throw new Error('用法：npm run eval:review -- [--json] 或 --git <仓库根目录> <基线> <目标> [--evidence <Git 文件路径>] [--json]');
  const report = await evaluateOffline();
  if (json) console.log(JSON.stringify(report, null, 2));
  else {
    const s = report.summary;
    console.log('离线受控回放（真实模型请求：0；这些数字不代表模型准确率）');
    console.table(report.cases.map((item) => ({
      样本: item.id, 拓扑: item.applicability.topology, 变更覆盖: `${item.covered}/${item.scopeSides}`, 状态: item.status,
      变更片段候选: item.score.diff.hits + item.score.diff.extra, 业务链候选: item.score.chain.hits + item.score.chain.extra,
      确认: item.score.confirmed.join(', '), 排除: item.score.dismissed.join(', '), 待核实: item.score.unresolved.join(', '),
    })));
    console.log(`预标注根因 ${s.expectedDefects}；变更片段候选命中 ${s.diffHits}，补证候选命中 ${s.chainHits}，反证后确认 ${s.confirmedHits}。`);
    for (const regression of report.regressions) console.error(regression);
  }
  if (report.regressions.length) process.exitCode = 1;
}
