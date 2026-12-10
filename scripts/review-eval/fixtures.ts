export const ruleIds = ['round-at-total', 'payment-replay', 'queue-handoff'] as const;
export type RuleId = (typeof ruleIds)[number];
export type RuleState = 'enabled' | 'not-applicable' | 'unknown';
export type Topology = 'single-workload' | 'cross-workload' | 'separate-workloads' | 'unknown';
export type Snapshot = Readonly<Record<string, string>>;

export interface ReviewInput {
  base: Snapshot;
  head: Snapshot;
  // These facts represent a pinned, complete deployment declaration in the synthetic cases, not inferred production facts.
  deployment: {
    source: string;
    workloads: readonly string[];
    internalEdges: readonly [string, string][];
    scope: Partial<Record<RuleId, readonly string[]>>;
  } | null;
  links?: Readonly<Record<string, readonly string[]>>;
  unreadableHead?: readonly string[];
}

export interface Truth {
  defects: readonly { root: RuleId; severity: 'high' | 'medium'; evidence: readonly { path: string; quote: string }[] }[];
  questions: readonly RuleId[];
  rules: Partial<Record<RuleId, RuleState>>;
  topology?: Topology;
  partial?: true;
}

interface Fixture {
  id: string;
  family: string;
  input: ReviewInput;
  truth: Truth;
}

const paymentPath = 'billing/charge.ts';
const callerPath = 'billing/on-renewal.ts';
const workerPath = 'worker/reschedule.ts';
const queuePath = 'worker/retry.ts';
const amountPath = 'billing/proration.ts';
const copyPath = 'ui/banner.ts';

const paymentDeployment: ReviewInput['deployment'] = {
  source: 'fixture:billing-production',
  workloads: ['billing'],
  internalEdges: [],
  scope: { 'payment-replay': [paymentPath, callerPath], 'round-at-total': [amountPath] },
};
const queueDeployment: ReviewInput['deployment'] = {
  source: 'fixture:jobs-production',
  workloads: ['api', 'worker'],
  internalEdges: [['api', 'worker']],
  scope: { 'queue-handoff': [workerPath, queuePath] },
};

function billing(caller: string, overrides: Partial<Pick<ReviewInput, 'deployment' | 'unreadableHead'>> = {}): ReviewInput {
  return {
    base: {
      [paymentPath]: 'export function charge(order: Order) {\n  return gateway.chargeOnce(order.id, order);\n}\n',
      [callerPath]: caller,
    },
    head: {
      [paymentPath]: 'export function charge(order: Order) {\n  return gateway.charge(order);\n}\n',
      [callerPath]: caller,
    },
    deployment: paymentDeployment,
    links: { [paymentPath]: [callerPath] },
    ...overrides,
  };
}

function retry(body: string): ReviewInput {
  const helper = `export async function retry(job: Job) {\n${body}\n}\n`;
  return {
    base: {
      [workerPath]: 'export async function reschedule(job: Job) {\n  await queue.schedule(job);\n  await queue.ack(job.id);\n}\n',
      [queuePath]: helper,
    },
    head: {
      [workerPath]: 'export async function reschedule(job: Job) {\n  return retry(job);\n}\n',
      [queuePath]: helper,
    },
    deployment: queueDeployment,
    links: { [workerPath]: [queuePath] },
  };
}

const directCaller = 'export function onRenewal(event: Renewal) {\n  // The delivery is retried when acknowledgement fails.\n  return charge(event.order);\n}\n';
const protectedCaller = 'export function onRenewal(event: Renewal) {\n  // Fixture contract: receipts.once durably commits the charge once per order ID.\n  return receipts.once(event.order.id, () => charge(event.order));\n}\n';
const paymentDefect: Truth['defects'][number] = {
  root: 'payment-replay', severity: 'high',
  evidence: [
    { path: paymentPath, quote: 'return gateway.charge(order);' },
    { path: callerPath, quote: 'return charge(event.order);' },
  ],
};
const copy: ReviewInput = {
  base: { [copyPath]: 'export const banner = "Welcome";\n' },
  head: { [copyPath]: 'export const banner = "Welcome back";\n' },
  deployment: queueDeployment,
};

export const fixtures: readonly Fixture[] = [
  {
    id: 'billing-replay', family: 'billing-boundary', input: billing(directCaller),
    truth: { defects: [paymentDefect], questions: [],
      rules: { 'payment-replay': 'enabled', 'queue-handoff': 'not-applicable' }, topology: 'single-workload' },
  },
  {
    id: 'billing-upstream-guard', family: 'billing-boundary', input: billing(protectedCaller),
    truth: { defects: [], questions: [], rules: { 'payment-replay': 'enabled' } },
  },
  {
    id: 'billing-missing-caller', family: 'billing-boundary', input: billing(directCaller, { unreadableHead: [callerPath] }),
    truth: { defects: [], questions: ['payment-replay'], rules: { 'payment-replay': 'enabled' } },
  },
  {
    id: 'billing-unknown-topology', family: 'billing-boundary', input: billing(directCaller, { deployment: null }),
    truth: { defects: [paymentDefect], questions: [],
      rules: { 'payment-replay': 'unknown' }, topology: 'unknown' },
  },
  {
    id: 'retry-order-lost', family: 'queue-order',
    input: retry('  await queue.ack(job.id);\n  await queue.schedule(job);'),
    truth: { defects: [{ root: 'queue-handoff', severity: 'high', evidence: [
      { path: workerPath, quote: 'return retry(job);' },
      { path: queuePath, quote: 'await queue.ack(job.id);' },
      { path: queuePath, quote: 'await queue.schedule(job);' },
    ] }], questions: [],
      rules: { 'queue-handoff': 'enabled' }, topology: 'cross-workload' },
  },
  {
    id: 'retry-order-protected', family: 'queue-order',
    input: retry('  await queue.schedule(job);\n  await queue.ack(job.id);'),
    truth: { defects: [], questions: [], rules: { 'queue-handoff': 'enabled' } },
  },
  {
    id: 'proration-rounding', family: 'billing-amount',
    input: {
      base: { [amountPath]: 'export function prorate(total: number, days: number, remaining: number) {\n  return Math.round(total * remaining / days);\n}\n' },
      head: { [amountPath]: 'export function prorate(total: number, days: number, remaining: number) {\n  return Math.round(total / days) * remaining;\n}\n' },
      deployment: paymentDeployment,
    },
    truth: { defects: [{ root: 'round-at-total', severity: 'medium',
      evidence: [{ path: amountPath, quote: 'return Math.round(total / days) * remaining;' }] }], questions: [],
      rules: { 'round-at-total': 'enabled', 'payment-replay': 'not-applicable' } },
  },
  {
    id: 'copy-only', family: 'copy', input: copy,
    truth: { defects: [], questions: [], rules: { 'queue-handoff': 'not-applicable' }, topology: 'cross-workload' },
  },
  {
    id: 'unreadable-change', family: 'copy', input: { ...copy, unreadableHead: [copyPath] },
    truth: { defects: [], questions: [], rules: { 'queue-handoff': 'not-applicable' }, partial: true },
  },
];
