import { businessCitations, businessList, businessRecord, businessText } from '../../src/review/businessReview';
import type { BusinessEvidence, BusinessModelPhase } from '../../src/review/businessReview';
import type { RuleId, RuleState } from './fixtures';

export type RuleStates = Readonly<Record<RuleId, RuleState>>;

const titles: Record<RuleId, string> = {
  'payment-replay': '续费重投可能重复扣费',
  'queue-handoff': '调度失败后原任务可能已被确认',
  'round-at-total': '提前舍入改变了按比例计费金额',
};
const charge = 'return gateway.charge(order);';
const retry = 'return retry(job);';
const direct = 'return charge(event.order);';
const guarded = 'return receipts.once(event.order.id, () => charge(event.order));';
const guardContract = 'Fixture contract: receipts.once durably commits the charge once per order ID.';
const ack = 'await queue.ack(job.id);';
const schedule = 'await queue.schedule(job);';
const rounding = 'return Math.round(total / days) * remaining;';

type Source = Pick<BusinessEvidence, 'id' | 'path' | 'side' | 'text'>;
type Phase = BusinessModelPhase | 'diff';
function locate(evidence: readonly Source[], quote: string, path?: string) {
  const source = evidence.find((item) => item.side === 'head' && (!path || item.path === path) && item.text.includes(quote));
  return source && { source, ref: { evidenceId: source.id, quote } };
}

export function discover(phase: Phase, evidence: readonly Source[], rules: RuleStates) {
  const candidates: Record<string, unknown>[] = [];
  const requests: { file: string; symbol: string; kind: 'references'; question: string }[] = [];
  function add(root: RuleId, trigger: string, impact: string, refs: { evidenceId: string; quote: string }[]) {
    candidates.push({ kind: 'implementation', title: titles[root], cause: root, trigger, impact, requirementIds: [], evidence: refs });
  }
  const payment = locate(evidence, charge);
  if (phase !== 'global' && payment && rules['payment-replay'] !== 'not-applicable') {
    add('payment-replay', '扣费后投递确认失败，同一事件重投。', '需要核对入口是否保证同一账单只扣费一次。', [payment.ref]);
    if (phase === 'discover') requests.push({ file: payment.source.path, symbol: 'charge', kind: 'references', question: '重投入口有无持久化幂等保障？' });
  }
  const amount = locate(evidence, rounding);
  if (phase !== 'global' && amount && rules['round-at-total'] !== 'not-applicable') {
    add('round-at-total', '每日差额不能整除。', '先舍入再乘，将改变最终账单金额。', [amount.ref]);
  }
  const entry = locate(evidence, retry);
  if (entry && rules['queue-handoff'] !== 'not-applicable') {
    if (phase === 'discover') requests.push({ file: entry.source.path, symbol: 'retry', kind: 'references', question: '确认和再次入队的顺序是什么？' });
    const removal = locate(evidence, ack, 'worker/retry.ts');
    const enqueue = locate(evidence, schedule, 'worker/retry.ts');
    if (phase === 'global' && removal && enqueue && removal.source.text.indexOf(ack) < removal.source.text.indexOf(schedule)) {
      add('queue-handoff', '确认原任务成功，随后再次入队失败。', '重试任务丢失。', [entry.ref, removal.ref, enqueue.ref]);
    }
  }
  return { summary: '离线回放：候选与引用仅来自本阶段的合成证据。', candidates, requests };
}

function readEvidence(payload: Record<string, unknown>): Source[] {
  return businessList(payload.evidence, 256).map((value) => {
    const item = businessRecord(value);
    const side = item.side;
    if (side !== 'head' && side !== 'base' && side !== 'material') throw new Error('离线阶段收到了无效的证据侧。');
    return { id: businessText(item.id), path: businessText(item.path), side, text: businessText(item.text) };
  });
}

// Controlled responses exercise the real engine's contracts; this is not a code detector or a model.
export function replay(phase: BusinessModelPhase, raw: unknown, rules: RuleStates): unknown {
  const payload = businessRecord(raw);
  if (phase === 'plan') {
    const files = businessList(payload.files).map((file) => businessText(businessRecord(file).path));
    return { units: [{ id: 'fixture-unit', goal: '核对本次变更及关联运行路径', files, requirementIds: [] }] };
  }
  if (phase === 'assess') return { requirements: [], premises: [], priorCritical: [] };
  const evidence = readEvidence(payload);
  if (phase !== 'verify') return discover(phase, evidence, rules);
  return {
    decisions: businessList(payload.candidates).map((entry) => {
      const c = businessRecord(entry);
      const base = {
        candidateIds: [c.id], title: c.title, cause: c.cause, trigger: c.trigger, impact: c.impact,
        requirementIds: [], evidence: businessList(c.evidence), counterEvidence: [], critical: null,
        attribution: 'unknown', status: 'confirmed', kind: 'implementation', severity: c.cause === 'round-at-total' ? 'medium' : 'high',
      };
      if (c.cause !== 'payment-replay') return { ...base, counterRationale: '根据当前源码中的计算或副作用次序核对。' };
      const protection = locate(evidence, guarded);
      const contract = protection && locate(evidence, guardContract, protection.source.path);
      if (protection && contract) return { ...base, kind: 'reasonable', status: 'dismissed', counterEvidence: [protection.ref, contract.ref],
        counterRationale: '重投入口使用同一账单 ID 的持久化去重，调用点没有重复扣费。' };
      const caller = locate(evidence, direct);
      if (caller) return { ...base, evidence: [...base.evidence, caller.ref], counterRationale: '会重投的入口直接调用扣费，没有幂等包装。' };
      return { ...base, kind: 'question', status: 'unresolved', counterRationale: '未读到重投入口，不能推断是否有幂等保护。',
        critical: { dependsOn: '同一账单只扣费一次', impact: '重投可能再次扣费',
          missingEvidence: '实际重投入口的调用契约', question: '入口是否做了持久化去重？' } };
    }),
  };
}

export function diffCandidates(evidence: readonly BusinessEvidence[], rules: RuleStates) {
  return discover('diff', evidence, rules).candidates.map((candidate) => ({
    root: businessText(candidate.cause), evidence: businessCitations(candidate.evidence, evidence),
  }));
}
