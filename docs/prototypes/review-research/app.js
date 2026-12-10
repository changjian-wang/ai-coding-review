(function () {
  'use strict';
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const file = (id, path, rows, changed = true) => ({ id, path, changed, rows: rows.map(([n, text, kind = 'context']) => ({ n, text, kind })) });
  const specs = [
    {
      id: 'renewal', number: 218, repo: 'billing-service', title: '订阅续费：合并账单生成与自动扣费', author: 'dev-a', branch: 'feat/renewal-pipeline', base: 'main', head: 'b701c2e', risk: 'high', age: '24 分钟前',
      description: '把续费事件中的账单生成和扣费放到同一条处理链中。需要保持事件重投安全，并以整数分计算剩余周期的费用。',
      checks: ['同一续费周期不应产生重复扣费', '金额以整数分存储，最后一步舍入'],
      files: [
        file('renewal', 'src/billing/renewal.ts', [[31, 'export async function renew(event: RenewalEvent) {'], [32, '  const invoice = await invoices.forPeriod(event.customerId, event.period);'], [34, '  await enqueueCharge(invoice.id);', 'del'], [35, '  await charges.create({ invoiceId: invoice.id, amount: invoice.total });', 'add'], [36, '  await events.markProcessed(event.id);', 'add'], [37, '  return invoice;'], [38, '}']]),
        file('proration', 'src/billing/proration.ts', [[14, 'export function prorate(deltaCents: number, days: number, remaining: number) {'], [15, '  return Math.round(deltaCents / days) * remaining;', 'add'], [16, '}']]),
        file('charges', 'src/payments/charges.ts', [[20, 'export async function create(input: ChargeInput) {'], [21, '  // Caller must supply the idempotency boundary.'], [22, '  return gateway.charge(input);'], [23, '}'], [25, 'export async function createOnce(key: string, input: ChargeInput) {'], [26, '  return ledger.once(key, () => gateway.charge(input));'], [27, '}']], false),
        file('consumer', 'src/events/consumer.ts', [[42, 'try {'], [43, '  await handler(event);'], [44, '  await queue.ack(event.id);'], [45, '} catch (error) {'], [46, '  await queue.retry(event.id);'], [47, '}']], false),
      ],
      findings: [
        { id: 'R1', severity: 'high', title: '续费事件重投可能重复扣费', file: 'renewal', line: 35, summary: '扣费成功、标记事件失败时，消费者会重投同一事件。新的扣费调用没有传入账单幂等键。', trigger: '支付网关已扣费，但 markProcessed 或队列确认失败。', impact: '同一个账单可能被再次扣款；账单查询本身不能防止第二次调用支付网关。', evidence: [{ file: 'consumer', line: 46, text: '消费失败会重投整个处理函数。' }, { file: 'charges', line: 22, text: 'create 直接访问网关；同模块已有带账本去重的 createOnce。' }], counter: '已核对消费者和支付封装：它们没有为 create 补上幂等边界。这里不是要求再加一层通用重试。', fix: [{ n: 35, text: '  await charges.createOnce(invoice.id, { invoiceId: invoice.id, amount: invoice.total });' }], tests: '模拟扣费成功后事件确认失败，再投递同一事件；断言只有一次网关扣费。' },
        { id: 'R2', severity: 'medium', title: '提前舍入造成按比例账单误差', file: 'proration', line: 15, summary: '先舍入每日单价、再乘剩余天数，会累计舍入误差；应在最终金额上舍入。', trigger: '周期差价不能被周期天数整除。', impact: '例如差价 1000 分、周期 30 天、剩余 17 天：当前得到 561 分，最终舍入应为 567 分。', evidence: [{ file: 'proration', line: 15, text: 'Math.round 位于乘法之前，舍入后的每日金额被重复累计。' }], counter: '输入、持久化和支付封装均使用整数分；这不是显示层格式化差异。', fix: [{ n: 15, text: '  return Math.round(deltaCents * remaining / days);' }], tests: '覆盖 1000 / 30 × 17、负差价及完整周期；校验舍入只发生在最终金额。' },
      ],
    },
    {
      id: 'exports', number: 219, repo: 'identity-api', title: '为管理后台增加批量用户导出', author: 'dev-b', branch: 'feat/bulk-export', base: 'main', head: 'c83d42a', risk: 'high', age: '1 小时前',
      description: '允许管理员按传入的用户 ID 导出用户资料。租户管理员只能导出所属租户的数据。',
      checks: ['导出结果必须受当前租户约束'],
      files: [
        file('export', 'src/users/export.ts', [[18, 'export async function exportUsers(request: Request) {'], [19, '  const actor = await requireTenantAdmin(request);'], [20, '  const ids = await request.json();', 'add'], [21, '  return users.findMany({ where: { id: { in: ids } } });', 'add'], [22, '}']]),
        file('auth', 'src/auth/tenant.ts', [[8, 'export async function requireTenantAdmin(request: Request) {'], [9, '  const actor = await session(request);'], [10, '  if (!actor.roles.includes("tenant-admin")) throw new Forbidden();'], [11, '  return actor;'], [12, '}'], [14, '// Database queries must include actor.tenantId; no row-level policy.']], false),
      ],
      findings: [{ id: 'R1', severity: 'high', title: '导出查询遗漏租户边界', file: 'export', line: 21, summary: '鉴权只证明调用者是某个租户的管理员。查询任意 ID 时没有约束 tenantId。', trigger: '传入其他租户的用户 ID。', impact: '可能跨租户导出用户资料。', evidence: [{ file: 'auth', line: 14, text: '鉴权模块明确要求数据查询包含租户条件，数据库没有行级策略兜底。' }], counter: '已区分角色鉴权与数据范围：角色检查不能替代查询的租户过滤。', fix: [{ n: 21, text: '  return users.findMany({ where: { tenantId: actor.tenantId, id: { in: ids } } });' }], tests: '以租户 A 管理员请求 A/B 两租户的 ID，断言导出只含 A 的用户。' }],
    },
    {
      id: 'copy', number: 220, repo: 'billing-service', title: '优化账单空状态文案与帮助入口', author: 'dev-c', branch: 'ui/invoice-empty', base: 'main', head: 'a13e09b', risk: 'low', age: '2 小时前',
      description: '调整无账单时的引导文案，不改变费用计算或账单权限。',
      checks: ['帮助入口使用现有内部路由'],
      files: [file('empty', 'src/ui/invoice-empty.ts', [[5, 'export const emptyState = {'], [6, '  title: "还没有账单",', 'add'], [7, '  description: "账单生成后会显示在这里。",', 'add'], [8, '  helpRoute: routes.billingHelp,'], [9, '};']])],
      findings: [],
    },
    {
      id: 'retry', number: 221, repo: 'event-worker', title: '重试队列支持指数退避', author: 'dev-d', branch: 'feat/retry-backoff', base: 'main', head: 'd63f8e1', risk: 'medium', age: '3 小时前',
      description: '失败任务退避后重新入队。调度失败时，原任务必须仍可重试。',
      checks: ['重新入队成功之前不能确认原任务'],
      files: [
        file('retry', 'src/jobs/retry.ts', [[21, 'export async function reschedule(job: Job) {'], [22, '  const delay = Math.min(60_000, 1000 * 2 ** job.attempt);', 'add'], [23, '  await queue.ack(job.id);', 'add'], [24, '  await queue.schedule(job.payload, delay);', 'add'], [25, '}']]),
        file('queue', 'src/queue/client.ts', [[10, '// ack permanently removes the original job.'], [11, '// schedule may fail; the two operations are not transactional.']], false),
      ],
      findings: [{ id: 'R1', severity: 'high', title: '确认顺序可能导致重试任务丢失', file: 'retry', line: 23, summary: '先确认原任务，再尝试重新入队；调度失败时已经没有可重试的任务。', trigger: 'schedule 调用发生网络错误或调度服务不可用。', impact: '失败任务被静默丢弃。', evidence: [{ file: 'queue', line: 11, text: '确认与调度不是事务操作，调度错误不会恢复原任务。' }], counter: '退避时间已有上限，不需要再报告指数计算风险；问题是两个副作用的先后顺序。', fix: [{ n: 23, text: '  await queue.schedule(job.payload, delay);' }, { n: 24, text: '  await queue.ack(job.id);' }], tests: '让 schedule 抛错，断言 ack 未执行；调度成功后才允许确认。' }],
    },
  ];
  const [renewalDemo, exportDemo, copyDemo, retryDemo] = specs;
  const desktopTargets = [
    {
      ...renewalDemo, kind: 'pr', baseHead: '6a178c0',
      files: [...renewalDemo.files,
        file('renewal-test', 'tests/billing/renewal.test.ts', [[41, 'it("replays renewal after acknowledgement fails", async () => {'], [42, '  await deliverTwiceWhenFirstAckFails(event);'], [43, '  expect(gateway.charge).toHaveBeenCalled();'], [44, '});']], false),
      ],
      findings: renewalDemo.findings.map((item) => item.id === 'R1' ? {
        ...item, repairId: 'renewal-idempotency',
        evidence: [...item.evidence, { file: 'renewal-test', line: 43, text: '已有重投测试只断言调用过网关，没有约束扣费次数。与幂等修复一起收紧断言。' }],
        fix: [...item.fix, { file: 'renewal-test', n: 43, text: '  expect(gateway.charge).toHaveBeenCalledTimes(1);' }],
      } : item),
    },
    { ...exportDemo, kind: 'pr', baseHead: '78f309e' },
    { ...copyDemo, kind: 'branch', baseHead: '6a178c0' },
    { ...retryDemo, kind: 'branch', baseHead: 'b6f550c' },
    {
      ...retryDemo, id: 'retry-release', kind: 'branch', alternative: true, base: 'release/1.x', baseHead: 'bf917b0',
      description: '相对 release/1.x，只有退避延时改变。确认原任务的顺序在此基线已存在，不作为本次新增问题。',
      files: [
        file('retry', retryDemo.files[0].path, [[21, 'export async function reschedule(job: Job) {'], [22, '  const delay = 1000;', 'del'], [22, '  const delay = Math.min(60_000, 1000 * 2 ** job.attempt);', 'add'], [23, '  await queue.ack(job.id);'], [24, '  await queue.schedule(job.payload, delay);'], [25, '}']]),
        retryDemo.files[1],
      ],
      findings: [],
    },
  ];
  const desktopParallelism = 2;
  const severityLabel = { high: '高影响', medium: '中影响', low: '低影响' };
  const statusLabel = { open: '待判断', confirmed: '已采纳', dismissed: '不采纳', 'patch-applied': '待检查', fixed: '演示提交已复审' };
  const verdictLabel = { changes: '要求修改', comment: '仅评论', approve: '通过' };
  function definition(pr) { return (pr.task ? desktopTargets : specs).find((item) => item.id === pr.id); }
  function desktopTarget(id) {
    const target = desktopTargets.find((item) => item.id === id);
    if (!target) throw new Error('找不到这个示例审查目标。');
    return target;
  }
  function targetLabel(spec) { return spec.kind === 'branch' ? `分支 ${spec.branch}` : `PR #${spec.number}`; }
  function getPR(state, id) {
    const pr = state.pulls.find((item) => item.id === id);
    if (!pr) throw new Error('找不到这项任务，未切换当前审查。');
    return pr;
  }
  function seedFindings(pr) { return clone(definition(pr).findings).map((item) => ({ ...item, status: 'open', reason: '' })); }
  function makeReview(spec, phase) {
    return { id: spec.id, head: spec.head, snapshot: 1, revision: 0, context: '', contextRevision: 0, notes: null, notesKey: null, chatDraft: '', patches: {}, messages: [], repairChats: [], findings: [], view: { file: spec.files[0].id, finding: null, repair: null, tab: 'findings', files: 'changed', code: 'diff' }, review: { phase, head: spec.head, revision: 0, stage: 0 } };
  }
  function createState(isDesktop = false) {
    const state = { route: isDesktop ? 'new-review' : 'inbox', active: null, filter: 'pending', repo: 'all', search: '', connected: true, enabledRepos: [...new Set(specs.map((spec) => spec.repo))], records: [], pulls: [] };
    if (!isDesktop) state.pulls = specs.map((spec, index) => {
      const pr = makeReview(spec, index ? 'idle' : 'ready');
      if (!index) { pr.findings = seedFindings(pr); pr.view.finding = pr.findings[0].id; }
      return pr;
    });
    return state;
  }
  function inFlight(pr) { return ['queued', 'running'].includes(pr.review.phase); }
  function enqueueDesktopTasks(state, ids, options) {
    if (!ids.length) throw new Error('请选择至少一个分支或 PR。');
    if (new Set(ids).size !== ids.length || state.pulls.some((pr) => ids.includes(pr.id))) throw new Error('这个比较范围已经有任务，请到“审查任务”查看，不重复创建。');
    const tasks = ids.map((id) => {
      const spec = desktopTarget(id);
      const pr = makeReview(spec, 'queued');
      pr.task = {
        policyRevision: options.policy.revision,
        checks: [...options.checks],
        instructions: options.policy.repositoryInstructions[`northstar/${spec.repo}`] ?? '',
        model: null,
      };
      connected(state, pr);
      return pr;
    });
    state.pulls.push(...tasks);
  }
  function requeueDesktopTask(state, id) {
    const pr = getPR(state, id);
    connected(state, pr);
    if (inFlight(pr)) throw new Error('此任务已在队列中，不重复启动。');
    pr.review = { phase: 'queued', head: pr.head, revision: pr.revision, stage: 0 };
  }
  function startQueuedReviews(state) {
    let available = desktopParallelism - state.pulls.filter((pr) => pr.review.phase === 'running').length;
    const started = [];
    for (const pr of state.pulls) {
      if (available <= 0) break;
      if (pr.review.phase !== 'queued') continue;
      try {
        beginReview(state, pr.id);
        started.push(pr);
        available -= 1;
      } catch (error) {
        pr.review.phase = 'failed';
        pr.review.message = error.message;
      }
    }
    return started;
  }
  function current(pr) { return ['ready', 'limited'].includes(pr.review.phase) && pr.review.head === pr.head && pr.review.revision === pr.revision; }
  function requireCurrent(pr) { if (!current(pr)) throw new Error('结果不对应当前快照，请完成本次审查后再处置。'); }
  function connected(state, pr) {
    if (!state.connected || !state.enabledRepos.includes(definition(pr).repo)) throw new Error('当前仓库未连接。缓存代码仍可阅读，请先在“仓库连接”恢复访问。');
  }
  function beginReview(state, id) {
    const pr = getPR(state, id);
    connected(state, pr);
    if (pr.review.phase === 'running') throw new Error('此任务已在审查中。');
    pr.review = { phase: 'running', head: pr.head, revision: pr.revision, stage: 0 };
  }
  function cancelReview(pr) {
    if (!inFlight(pr)) throw new Error('没有排队或进行中的审查。');
    pr.review.phase = 'cancelled';
  }
  function completeReview(pr) {
    if (pr.review.phase !== 'running' || pr.review.head !== pr.head || pr.review.revision !== pr.revision) throw new Error('审查快照已经变化，未把旧结果标为成功。');
    const previous = new Map(pr.findings.map((item) => [item.id, item]));
    pr.findings = pr.snapshot === 1 ? seedFindings(pr).map((item) => {
      const finding = previous.get(item.id) || item, patch = pr.patches[item.id];
      if (patch) finding.status = patch.validation === 'passed' && patch.key === snapshotKey(pr) ? 'fixed' : patch.validation === 'failed' ? 'confirmed' : 'patch-applied';
      return finding;
    }) : [];
    pr.review.phase = pr.snapshot > 1 || pr.context.trim() ? 'limited' : 'ready';
    pr.view.finding = pr.findings.some((f) => f.id === pr.view.finding) ? pr.view.finding : pr.findings[0]?.id ?? null;
  }
  function snapshotKey(pr) { return `${pr.id}/${pr.head}/${pr.revision}/context-${pr.contextRevision}`; }
  function findingById(pr, id) {
    const finding = pr.findings.find((item) => item.id === id);
    if (!finding) throw new Error('当前结果中不存在这条发现。');
    return finding;
  }
  function repairId(finding) { return finding.repairId ?? finding.id; }
  function repairMembers(pr, finding) {
    return pr.task ? pr.findings.filter((item) => repairId(item) === repairId(finding)) : [finding];
  }
  function repairable(pr, finding) {
    return current(pr) && !!finding && finding.status !== 'dismissed' && repairMembers(pr, finding).every((item) => !pr.patches[item.id]);
  }
  function activeRepair(pr) { return pr.repairChats.find((item) => item.id === pr.view.repair); }
  function repairFinding(pr, repair) {
    const members = pr.findings.filter((item) => repairId(item) === repair.id);
    return members.find((item) => item.status !== 'dismissed') ?? members[0];
  }
  function openRepairChat(pr, findingId) {
    if (!pr.task) throw new Error('修复任务对话只在桌面原型中可用。');
    const finding = findingById(pr, findingId), id = repairId(finding);
    let repair = pr.repairChats.find((item) => item.id === id);
    if (!repair) {
      if (!repairable(pr, finding)) throw new Error('当前发现不能发起修复。');
      repair = { id, model: null, messages: [], draft: '' };
      pr.repairChats.push(repair);
    }
    pr.view.repair = id;
    return repair;
  }
  function availableModel(account, id) {
    return account?.phase === 'connected' ? account.models.find((item) => item.id === id && item.enabled) : undefined;
  }
  function selectRepairModel(pr, model, account) {
    const repair = activeRepair(pr);
    if (!repair) throw new Error('请先从发现进入一个修复任务。');
    if (!availableModel(account, model)) throw new Error('当前账号未提供这个模型，未改变此对话的模型选择。');
    repair.model = model;
  }
  function repairSuggestion(pr, repair) {
    const key = snapshotKey(pr);
    return repair.messages.findLast((message) => message.key === key && message.proposal !== null &&
      pr.findings.some((finding) => finding.id === message.proposal && repairId(finding) === repair.id && repairable(pr, finding)));
  }
  function repairPreview(pr, id, key = snapshotKey(pr)) {
    if (key !== snapshotKey(pr)) throw new Error('方案对应的快照已变化，请重新生成建议。');
    const finding = findingById(pr, id);
    if (!repairable(pr, finding)) throw new Error('当前发现不能预览修复，请核对审查状态。');
    const members = repairMembers(pr, finding).filter((item) => item.status !== 'dismissed');
    const files = codeFiles(pr), changes = new Map();
    for (const item of members) {
      for (const edit of item.fix) {
        const source = files.find((f) => f.id === (edit.file ?? item.file));
        const row = source?.rows.find((r) => r.n === edit.n && r.kind !== 'del');
        if (!row) throw new Error('补丁位置不属于当前快照，未修改代码。');
        const lines = changes.get(source.path) ?? new Map();
        if (lines.has(edit.n) && lines.get(edit.n).after !== edit.text) throw new Error('同一修复的改动有冲突，未生成补丁。');
        lines.set(edit.n, { before: row.text, after: edit.text });
        changes.set(source.path, lines);
      }
    }
    return { pr: pr.id, id, token: key, members: members.map((item) => item.id), files: [...changes].map(([path, lines]) => {
      const sorted = [...lines].sort(([a], [b]) => a - b).map(([, edit]) => edit);
      return { path, before: sorted.map((edit) => edit.before).join('\n'), after: sorted.map((edit) => edit.after).join('\n') };
    }) };
  }
  function decide(pr, id, status, reason = '') {
    requireCurrent(pr);
    if (!['confirmed', 'dismissed', 'open'].includes(status)) throw new Error('未知的处置方式。');
    if (pr.patches[id]) throw new Error('请先撤销演示提交，再重新判断原始发现。');
    if (status === 'dismissed' && !reason.trim()) throw new Error('请说明不采纳的依据。');
    Object.assign(findingById(pr, id), { status, reason: status === 'dismissed' ? reason.trim() : '' });
  }
  function applyPatch(pr, id, token) {
    requireCurrent(pr);
    if (token !== snapshotKey(pr)) throw new Error('方案对应的快照已变化，请重新预览。');
    const preview = repairPreview(pr, id, token);
    pr.revision += 1;
    pr.head = `${definition(pr).head}-fix${pr.revision}`;
    for (const member of preview.members) pr.patches[member] = { validation: 'pending', key: null, ...(pr.task ? { version: 2 } : {}) };
    for (const item of pr.findings) if (pr.patches[item.id]) item.status = 'patch-applied';
    pr.review.phase = 'stale';
    selectCodeFile(pr, findingById(pr, id).file);
  }
  function validatePatches(pr, outcome) {
    if (!['passed', 'failed'].includes(outcome) || !Object.keys(pr.patches).length) throw new Error('请选择有效的检查结果，并先生成演示提交。');
    if (inFlight(pr)) throw new Error('排队或审查中不能改写检查结果。');
    for (const patch of Object.values(pr.patches)) Object.assign(patch, { validation: outcome, key: snapshotKey(pr) });
  }
  function undoPatch(pr, id) {
    if (!pr.patches[id] || inFlight(pr)) throw new Error('当前不能撤销该演示提交。');
    for (const item of repairMembers(pr, findingById(pr, id))) {
      if (pr.patches[item.id]) { delete pr.patches[item.id]; item.status = 'open'; }
    }
    pr.revision += 1;
    pr.head = `${definition(pr).head}-fix${pr.revision}`;
    for (const item of pr.findings) if (pr.patches[item.id]) item.status = 'patch-applied';
    pr.review.phase = 'stale';
    selectCodeFile(pr, pr.view.file);
  }
  function updateSnapshot(pr) {
    if (inFlight(pr)) throw new Error('请先取消或完成审查，再更新快照。');
    pr.snapshot += 1;
    pr.head = `${definition(pr).head}-new${pr.snapshot}`;
    pr.revision = 0;
    pr.patches = {};
    pr.findings = [];
    pr.view.finding = null;
    pr.review.phase = 'stale';
    selectCodeFile(pr, pr.view.file);
  }
  function setContext(pr, text) {
    if (inFlight(pr)) throw new Error('排队或审查中不能修改上下文。');
    if (pr.context === text) return;
    pr.context = text;
    pr.contextRevision += 1;
    pr.review.phase = 'stale';
  }
  function codeFiles(pr) {
    const files = clone(definition(pr).files);
    for (const [id, patch] of Object.entries(pr.patches)) {
      const finding = definition(pr).findings.find((item) => item.id === id);
      for (const edit of finding.fix) {
        // Earlier desktop saves only applied edits to the finding's own file.
        if (patch.version !== 2 && edit.file) continue;
        const source = files.find((item) => item.id === (edit.file ?? finding.file));
        const index = source.rows.findIndex((item) => item.n === edit.n && item.kind !== 'del');
        const row = source.rows[index];
        if (pr.task && row.kind === 'context') {
          source.rows.splice(index, 0, { ...row, kind: 'del' });
          row.kind = 'add';
        }
        row.text = edit.text;
        source.changed = true;
      }
    }
    if (pr.snapshot > 1) files[0].rows.push({ n: files[0].rows.at(-1).n + 1, text: `// Demo snapshot ${pr.snapshot}: this new commit has not been analyzed.`, kind: 'add' });
    return files;
  }
  function selectCodeFile(pr, id) {
    const target = codeFiles(pr).find((item) => item.id === id);
    if (!target) throw new Error('当前快照没有此文件。');
    pr.view.file = target.id;
    pr.view.files = target.changed ? 'changed' : 'context';
  }
  function publishGate(state, pr, verdict, body) {
    const reasons = [];
    if (!state.connected || !state.enabledRepos.includes(definition(pr).repo)) reasons.push('仓库未连接，不能发布。');
    if (!current(pr)) reasons.push('请完成当前快照的审查。');
    if (!Object.hasOwn(verdictLabel, verdict)) reasons.push('请选择有效的审查结论。');
    if (!body.trim()) reasons.push('请填写审查摘要。');
    if (verdict === 'approve') {
      if (pr.review.phase === 'limited') reasons.push('覆盖受限，不能通过。');
      if (pr.findings.some((item) => !['dismissed', 'fixed'].includes(item.status))) reasons.push('还有未闭合发现，不能通过。');
    }
    return reasons;
  }
  function publish(state, pr, verdict, body, token) {
    if (token !== snapshotKey(pr)) throw new Error('发布预览已过期，请重新核对当前快照。');
    const reasons = publishGate(state, pr, verdict, body);
    if (reasons.length) throw new Error(reasons.join(' '));
    const record = { id: `review-${state.records.length + 1}`, pr: pr.id, key: snapshotKey(pr), verdict, body: body.trim(), comments: pr.findings.filter((f) => f.status === 'confirmed').map((f) => ({ id: f.id, title: f.title, file: f.file, line: f.line })), at: new Date().toISOString() };
    state.records.unshift(record);
    return record;
  }
  function reviewed(state, pr) { return state.records.some((r) => r.key === snapshotKey(pr)); }
  function listPRs(state) {
    const query = state.search.trim().toLowerCase();
    return state.pulls.filter((pr) => {
      const spec = definition(pr);
      return (state.repo === 'all' || spec.repo === state.repo) && (!query || `${spec.title} ${spec.repo} ${spec.number}`.toLowerCase().includes(query)) && (state.filter !== 'pending' || !reviewed(state, pr)) && (state.filter !== 'high' || spec.risk === 'high');
    });
  }
  function changeConnection(state, value) {
    if (state.pulls.some((pr) => pr.review.phase === 'running')) throw new Error('请先结束进行中的审查，再修改连接。');
    state.connected = value;
  }
  function toggleRepo(state, repo, enabled) {
    if (!specs.some((item) => item.repo === repo)) throw new Error('未知仓库。');
    if (state.pulls.some((pr) => definition(pr).repo === repo && pr.review.phase === 'running')) throw new Error('该仓库正在审查中，不能移除。');
    state.enabledRepos = enabled ? [...new Set([...state.enabledRepos, repo])] : state.enabledRepos.filter((item) => item !== repo);
  }
  function answer(pr, question) {
    question = question.trim();
    if (!question) throw new Error('请输入问题。');
    const repair = activeRepair(pr);
    if (pr.task && !repair) throw new Error('请先从发现进入一个修复任务。');
    if (pr.task && question.length > 2400) throw new Error('修复对话每条最多 2400 字符。');
    const selected = repair ? repairFinding(pr, repair) : pr.findings.find((f) => f.id === pr.view.finding);
    if (repair && !selected) throw new Error('当前快照没有对应发现，只能查看历史对话。');
    let response, proposal = null;
    if (repair && /^(?:生成修复建议|(?:请)?帮我修复(?:当前问题|这条发现)?)[。！!？?]?$/.test(question)) {
      if (repairable(pr, selected)) {
        const preview = repairPreview(pr, selected.id);
        proposal = selected.id;
        response = `针对「${selected.title}」准备了当前快照的预设补丁，涉及 ${preview.files.length} 个文件。代码还没有改变。`;
      } else response = '当前修复任务不能生成新补丁。请确认已有修复状态，或先完成当前快照的复审。';
    } else if (/目的|摘要|做什么/.test(question)) response = `${pr.task ? '预设变更摘要' : '预设 PR 摘要'}：${definition(pr).description}`;
    else if (/验证|测试/.test(question) && selected) response = `预设验证建议：${selected.tests} 这里不会执行真实测试。`;
    else if (/为什么|解释|依据/.test(question) && selected) response = `${repair && !current(pr) ? '旧快照的预设依据（未对当前快照复核）' : '当前发现的预设依据'}：${selected.summary} ${selected.counter}`;
    else response = `这是离线问答演示，未调用模型，不能分析任意问题。可尝试“变更目的”“解释当前问题”“验证建议”${pr.task ? '或“生成修复建议”' : ''}。`;
    const message = { question, response, key: snapshotKey(pr), proposal };
    if (repair) repair.messages.push({ ...message, model: repair.model });
    else pr.messages.push(message);
    return response;
  }
  function serializeDemoWorkspace(state) {
    return JSON.stringify({
      version: 1,
      records: state.records,
      tasks: state.pulls.map(({ id, task, head, snapshot, revision, context, contextRevision, notes, notesKey, patches, findings, review, repairChats }) => ({
        id, task, head, snapshot, revision, context, contextRevision, notes, notesKey, patches,
        findings: findings.map(({ id, status, reason }) => ({ id, status, reason })),
        review: { ...review, stage: 0 },
        repairChats: repairChats.map(({ id, model, messages }) => ({ id, model, messages })),
      })),
    });
  }
  function restoreDemoWorkspace(serialized) {
    const raw = JSON.parse(serialized);
    const state = createState(true);
    const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
    const isText = (value) => typeof value === 'string';
    const optionalText = (value) => value === null || isText(value);
    const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
    const check = (condition) => { if (!condition) throw new Error('示例任务存档格式无效。'); };
    check(isObject(raw) && raw.version === 1 && Array.isArray(raw.tasks) && Array.isArray(raw.records));
    for (const row of raw.tasks) {
      check(isObject(row) && !state.pulls.some((pr) => pr.id === row.id));
      const spec = desktopTarget(row.id);
      const { task, review } = row;
      check(isObject(task) && isCount(task.policyRevision) && task.policyRevision > 0
        && Array.isArray(task.checks) && task.checks.every(isText) && isText(task.instructions) && optionalText(task.model));
      check(isCount(row.snapshot) && row.snapshot > 0 && isCount(row.revision)
        && isCount(row.contextRevision) && isText(row.context) && optionalText(row.notes) && optionalText(row.notesKey));
      const head = row.snapshot > 1 ? `${spec.head}-new${row.snapshot}` : row.revision ? `${spec.head}-fix${row.revision}` : spec.head;
      check(row.head === head && isObject(review) && ['queued', 'running', 'cancelled', 'failed', 'stale', 'ready', 'limited'].includes(review.phase)
        && isText(review.head) && isCount(review.revision) && (review.message === undefined || isText(review.message)));
      const pr = makeReview(spec, review.phase);
      Object.assign(pr, { head, task: { policyRevision: task.policyRevision, checks: task.checks, instructions: task.instructions, model: task.model },
        snapshot: row.snapshot, revision: row.revision, context: row.context, contextRevision: row.contextRevision, notes: row.notes, notesKey: row.notesKey });
      Object.assign(pr.review, { head: review.head, revision: review.revision, message: review.message });
      if (inFlight(pr)) {
        cancelReview(pr);
        pr.review.message = '上次关闭时任务未完成。可以重新运行演示审查。';
      }
      check(isObject(row.patches) && Array.isArray(row.findings));
      const known = seedFindings(pr);
      for (const item of row.findings) {
        check(isObject(item) && !pr.findings.some((f) => f.id === item.id) && Object.hasOwn(statusLabel, item.status) && isText(item.reason));
        const fixture = known.find((f) => f.id === item.id);
        check(fixture && row.snapshot === 1);
        pr.findings.push({ ...fixture, status: item.status, reason: item.reason });
      }
      for (const [id, patch] of Object.entries(row.patches)) {
        check(pr.findings.some((f) => f.id === id) && isObject(patch)
          && ['pending', 'passed', 'failed'].includes(patch.validation) && optionalText(patch.key)
          && (patch.version === undefined || patch.version === 2));
        pr.patches[id] = { validation: patch.validation, key: patch.key, ...(patch.version === 2 ? { version: 2 } : {}) };
      }
      const chats = row.repairChats === undefined ? [] : row.repairChats;
      check(Array.isArray(chats));
      for (const chat of chats) {
        check(isObject(chat) && !pr.repairChats.some((item) => item.id === chat.id)
          && known.some((item) => repairId(item) === chat.id) && Array.isArray(chat.messages)
          && (chat.model === undefined || optionalText(chat.model)));
        const messages = chat.messages.map((message) => {
          check(isObject(message) && isText(message.question) && message.question.length <= 2400
            && isText(message.response) && isText(message.key) && message.key.startsWith(`${pr.id}/`)
            && (message.model === undefined || optionalText(message.model))
            && (message.proposal === null || known.some((item) => item.id === message.proposal && repairId(item) === chat.id)));
          return { question: message.question, response: message.response, key: message.key, proposal: message.proposal, model: message.model };
        });
        pr.repairChats.push({ id: chat.id, model: chat.model === undefined ? pr.task.model : chat.model, messages, draft: '' });
      }
      pr.view.finding = pr.findings[0]?.id ?? null;
      pr.view.repair = pr.repairChats[0]?.id ?? null;
      state.pulls.push(pr);
    }
    state.records = raw.records.map((record) => {
      check(isObject(record) && isText(record.id) && /^review-\d+$/.test(record.id) && state.pulls.some((pr) => pr.id === record.pr)
        && isText(record.key) && Object.hasOwn(verdictLabel, record.verdict) && isText(record.body) && isText(record.at) && Array.isArray(record.comments));
      return record;
    });
    if (state.pulls.length) state.route = 'tasks';
    return state;
  }
  function indexLocalFiles(files) {
    const root = { path: '', children: [] };
    const directories = new Map([['', root]]);
    const leaves = files.map((file, index) => {
      const parts = file.path.split('/');
      const name = parts.pop();
      let parent = root;
      parts.forEach((segment, depth) => {
        const path = parent.path ? `${parent.path}/${segment}` : segment;
        let folder = directories.get(path);
        if (!folder) {
          folder = { kind: 'folder', name: segment, path, parent: parent.path, depth, children: [], count: 0 };
          directories.set(path, folder);
          parent.children.push(folder);
        }
        folder.count += 1;
        parent = folder;
      });
      const row = {
        ...file, kind: 'file', index, name, parent: parent.path, depth: parts.length,
        searchPath: file.path.toLowerCase(), searchPrevious: file.previousPath?.toLowerCase(),
      };
      parent.children.push(row);
      return row;
    });
    const order = new Intl.Collator(undefined, { numeric: true });
    for (const { children } of directories.values()) {
      children.sort((a, b) => (a.kind === 'file') - (b.kind === 'file') || order.compare(a.name, b.name));
      children.forEach((row, index) => { row.position = index + 1; row.siblings = children.length; });
    }
    return { folders: root.children, files: leaves };
  }
  function localFileRows(index, expanded, filter) {
    const query = filter.trim().toLowerCase();
    if (query) return index.files.filter((row) => row.searchPath.includes(query) || row.searchPrevious?.includes(query));
    const rows = [];
    const stack = [index.folders.values()];
    while (stack.length) {
      const next = stack.at(-1).next();
      if (next.done) { stack.pop(); continue; }
      const row = next.value;
      rows.push(row);
      if (row.kind === 'folder' && expanded.has(row.path)) stack.push(row.children.values());
    }
    return rows;
  }
  function localFileWindow(count, scrollTop, height, rowHeight) {
    const top = Math.min(scrollTop, Math.max(0, count * rowHeight - height));
    const overscan = 6;
    return {
      start: Math.max(0, Math.floor(top / rowHeight) - overscan),
      end: Math.min(count, Math.ceil((top + height) / rowHeight) + overscan),
    };
  }
  function localFileSplit(available, preferred = null) {
    const min = Math.min(168, Math.floor(available * 0.4));
    const max = Math.max(min, available - 360);
    const defaultWidth = Math.min(246, Math.max(168, Math.round(available * 0.22)));
    return { min, max, width: Math.min(max, Math.max(min, Math.round(preferred ?? defaultWidth))) };
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createState, getPR, definition, listPRs, current, beginReview, cancelReview, completeReview, snapshotKey, decide, applyPatch, validatePatches, undoPatch, updateSnapshot, setContext, codeFiles, publishGate, publish, reviewed, changeConnection, toggleRepo, answer, enqueueDesktopTasks, requeueDesktopTask, startQueuedReviews, openRepairChat, selectRepairModel, repairSuggestion, repairPreview, serializeDemoWorkspace, restoreDemoWorkspace, indexLocalFiles, localFileRows, localFileWindow, localFileSplit };
    return;
  }

  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const paths = { check: 'm5 12 4 4L19 6', inbox: 'M3 4h18v16H3ZM3 13h5l2 3h4l2-3h5', code: 'm8 5-7 7 7 7m8-14 7 7-7 7', branch: 'M6 3v15a3 3 0 0 0 3 3h3M6 10h8a4 4 0 0 0 4-4V3', arrow: 'm14 5-7 7 7 7', history: 'M3 4v6h6M3 10a9 9 0 1 1 1 7M12 7v5l3 2', link: 'm9 15 6-6M8 16l-2 2a4 4 0 0 1-5-6l5-5a4 4 0 0 1 6 0M16 8l2-2a4 4 0 0 1 5 6l-5 5a4 4 0 0 1-6 0', close: 'm6 6 12 12M6 18 18 6', search: 'M15 15l6 6M16 9a7 7 0 1 1-14 0 7 7 0 0 1 14 0', sun: 'M12 1v3M12 20v3M1 12h3M20 12h3M4 4l2 2M18 18l2 2M4 20l2-2M18 6l2-2M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0', info: 'M12 10v7M12 6h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0', play: 'm8 4 13 8-13 8V4', file: 'M14 2H5v20h14V7l-5-5ZM14 2v6h5M8 12h8M8 16h6', alert: 'm12 3 10 18H2L12 3ZM12 9v5M12 17h.01', message: 'M3 3h18v14H8l-5 4V3ZM7 8h10M7 12h7' };
  const icon = (name) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name] || paths.file}"/></svg>`;
  // Primer Octicons v19.12.0: the diff-* 16px glyphs (see THIRD-PARTY-NOTICES.txt).
  const changeIcons = {
    added: ['新增', 'M2.75 1h10.5c.966 0 1.75.784 1.75 1.75v10.5A1.75 1.75 0 0 1 13.25 15H2.75A1.75 1.75 0 0 1 1 13.25V2.75C1 1.784 1.784 1 2.75 1Zm10.5 1.5H2.75a.25.25 0 0 0-.25.25v10.5c0 .138.112.25.25.25h10.5a.25.25 0 0 0 .25-.25V2.75a.25.25 0 0 0-.25-.25ZM8 4a.75.75 0 0 1 .75.75v2.5h2.5a.75.75 0 0 1 0 1.5h-2.5v2.5a.75.75 0 0 1-1.5 0v-2.5h-2.5a.75.75 0 0 1 0-1.5h2.5v-2.5A.75.75 0 0 1 8 4Z'],
    modified: ['修改', 'M13.25 1c.966 0 1.75.784 1.75 1.75v10.5A1.75 1.75 0 0 1 13.25 15H2.75A1.75 1.75 0 0 1 1 13.25V2.75C1 1.784 1.784 1 2.75 1ZM2.75 2.5a.25.25 0 0 0-.25.25v10.5c0 .138.112.25.25.25h10.5a.25.25 0 0 0 .25-.25V2.75a.25.25 0 0 0-.25-.25ZM8 10a2 2 0 1 1-.001-3.999A2 2 0 0 1 8 10Z'],
    deleted: ['删除', 'M13.25 1c.966 0 1.75.784 1.75 1.75v10.5A1.75 1.75 0 0 1 13.25 15H2.75A1.75 1.75 0 0 1 1 13.25V2.75C1 1.784 1.784 1 2.75 1ZM2.75 2.5a.25.25 0 0 0-.25.25v10.5c0 .138.112.25.25.25h10.5a.25.25 0 0 0 .25-.25V2.75a.25.25 0 0 0-.25-.25Zm8.5 6.25h-6.5a.75.75 0 0 1 0-1.5h6.5a.75.75 0 0 1 0 1.5Z'],
    renamed: ['改名', 'M13.25 1c.966 0 1.75.784 1.75 1.75v10.5A1.75 1.75 0 0 1 13.25 15H2.75A1.75 1.75 0 0 1 1 13.25V2.75C1 1.784 1.784 1 2.75 1ZM2.75 2.5a.25.25 0 0 0-.25.25v10.5c0 .138.112.25.25.25h10.5a.25.25 0 0 0 .25-.25V2.75a.25.25 0 0 0-.25-.25Zm9.03 6.03-3.25 3.25a.749.749 0 0 1-1.275-.326.749.749 0 0 1 .215-.734l1.97-1.97H4.75a.75.75 0 0 1 0-1.5h4.69L7.47 5.28a.751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018l3.25 3.25a.75.75 0 0 1 0 1.06Z'],
  };
  function fileIcon(status) {
    const change = Object.hasOwn(changeIcons, status) ? changeIcons[status] : null;
    return change ? `<svg class="diff-status ${status}" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="${change[1]}"/></svg><span class="sr-only">${change[0]} </span>` : icon('file');
  }
  const badge = (text, tone = '') => `<span class="badge ${tone}">${esc(text)}</span>`;
  const app = document.getElementById('app'), dialog = document.getElementById('dialog'), toast = document.getElementById('toast');
  const desktop = window.reviewStudioDesktop ?? null;
  const localGit = typeof desktop?.localGit === 'function' ? {
    repo: null, base: '', head: '', snapshot: null, task: null, id: '', error: '', busy: '',
    tasks: null, taskListError: '', taskListRequest: 0, run: null,
    tab: 'diff', navigators: {}, file: null, filesHidden: false, filesWidth: null, wrap: true,
  } : null;
  const localFileResize = localGit && new ResizeObserver(paintLocalFileWindow);
  let localFileFrame = 0, localFileDrag = null;
  let reviewSource = localGit ? 'local' : 'demo';
  const workspaceKey = 'review-studio-desktop-demo-v1';
  let state = createState(!!desktop), timer, pendingPatch = null, pendingPublish = null, generation = 0;
  let demoOnly = false, renderedPage = '', taskFilter = 'all';
  let lastSavedWorkspace = null, storageError = '', unreadableWorkspace = false;
  const draft = { repos: new Set(), targets: new Set(), baselines: new Map(), checks: null };
  if (desktop) {
    try {
      lastSavedWorkspace = localStorage.getItem(workspaceKey);
      if (lastSavedWorkspace !== null) state = restoreDemoWorkspace(lastSavedWorkspace);
    } catch {
      unreadableWorkspace = true;
      storageError = '无法恢复本机示例任务。原存档未被覆盖；本次变更只保留在当前窗口。';
    }
  }
  function persistWorkspace() {
    if (!desktop || unreadableWorkspace) return;
    try {
      const saved = serializeDemoWorkspace(state);
      if (saved !== lastSavedWorkspace) localStorage.setItem(workspaceKey, saved);
      lastSavedWorkspace = saved;
      storageError = '';
    } catch {
      storageError = '无法保存本机示例任务，关闭窗口前请注意未保存的结果。';
    }
  }
  let desktopState = null, desktopBusy = false, desktopError = '', policyDraft = null, policyDirty = false;
  let accountOpen = false;
  let accountLoginTarget = null;
  let loginForm = null;
  let gcmLoginTarget = null;
  let policyRepository = 'northstar/billing-service';
  const runs = new Map(), stages = ['读取 PR 与变更意图', '追踪关联调用与保障', '核查发现与反例', '整理可操作的审查'];
  const active = () => getPR(state, state.active);
  function notify(text) { clearTimeout(timer); toast.textContent = text; toast.hidden = false; timer = setTimeout(() => { toast.hidden = true; }, 5000); }
  function modal(title, body, footer = '<button class="button" data-action="close">关闭</button>') {
    pendingPatch = null; pendingPublish = null;
    if (dialog.open) dialog.close();
    dialog.innerHTML = `<header class="modal-head"><h2 id="dialog-title">${title}</h2></header><div class="modal-body">${body}</div><footer class="modal-foot">${footer}</footer>`;
    dialog.showModal();
  }
  function phase(pr) { return ({ idle: '待 AI 审查', queued: '排队中', running: '正在审查', ready: '结果已就绪', limited: '覆盖受限', stale: pr.task && Object.keys(pr.patches).length ? '待检查 / 复审' : '需要重新审查', cancelled: '审查已取消', failed: '演示未完成' })[pr.review.phase]; }
  function nav() {
    const home = desktop ? 'new-review' : 'inbox';
    const results = desktop ? 'tasks' : 'inbox';
    const routes = desktop
      ? [['new-review', 'branch', '新建审查'], ['tasks', 'inbox', '审查任务'], ['policy', 'file', '审查规范']]
      : [['inbox', 'inbox', '审查收件箱'], ['history', 'history', '审查记录'], ['connections', 'link', '仓库连接']];
    const account = desktop ? accountControl() : '<div class="avatar-line"><span class="avatar">N</span><span class="account-label">Northstar 团队<small>演示账号 · 非真实登录</small></span></div>';
    const workspace = state.route === 'local-snapshot' || state.route === 'new-review' && reviewSource === 'local' ? '本地 Git · 只读'
      : state.route === 'tasks' && localGit ? '本机任务 · 本地与示例' : 'NORTHSTAR · 示例工作区';
    return `<aside class="nav"><a class="brand" href="#" data-action="route" data-route="${home}" aria-label="Review Studio 首页"><span>${icon('check')}</span><strong>Review Studio</strong></a><p class="workspace-label">${workspace}</p><nav aria-label="主要导航">${routes.map(([route, name, label]) => {
      const selected = state.route === route || ['pr', 'local-snapshot'].includes(state.route) && route === results;
      const count = route === results ? (desktop ? state.pulls.filter(inFlight).length + Number(!!localGit?.run) : state.pulls.filter((pr) => !reviewed(state, pr)).length) : null;
      return `<button class="nav-item ${selected ? 'active' : ''}" data-action="route" data-route="${route}" title="${label}" aria-label="${label}" ${selected ? 'aria-current="page"' : ''}>${icon(name)}<span>${label}</span>${count !== null && (!desktop || count) ? `<small>${count}</small>` : ''}</button>`;
    }).join('')}</nav><div class="nav-bottom"><button class="nav-item" data-action="theme" aria-label="切换外观" title="切换外观">${icon('sun')}<span>切换${document.documentElement.dataset.theme === 'light' ? '深色' : '浅色'}外观</span></button><button class="nav-item" data-action="about" aria-label="原型与设计依据" title="原型与设计依据">${icon('info')}<span>原型与设计依据</span></button>${account}</div></aside>`;
  }
  function pageHeader(kicker, title, copy, action = '') {
    return `<header class="page-header"><div><p class="eyebrow">${kicker}</p><h1>${title}</h1><p>${copy}</p></div>${action}</header>`;
  }
  function reviewSourceSwitch() {
    if (!localGit) return '';
    return `<div class="segments review-source" role="group" aria-label="代码来源">${[['local', '本地 Git'], ['demo', '示例仓库']].map(([id, label]) =>
      `<button id="source-${id}" type="button" data-action="select-review-source" data-id="${id}" class="${reviewSource === id ? 'selected' : ''}" aria-pressed="${reviewSource === id}">${label}</button>`).join('')}</div>`;
  }
  function localCode(file) {
    const text = file.text;
    if (!text) return `<p class="muted local-code-note">${file.kind === 'source' ? '这是空文件。' : '没有文本行变化；请查看文件状态或改名前后的路径。'}</p>`;
    const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
    const visible = 1500;
    let oldLine = 0, newLine = 0;
    const rows = lines.slice(0, visible).map((line, index) => {
      if (file.kind === 'source') return `<div class="code-row context"><span></span><span>${index + 1}</span><span></span><code>${esc(line)}</code></div>`;
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) { oldLine = Number(hunk[1]); newLine = Number(hunk[2]); }
      const marker = line[0];
      if (hunk || !['+', '-', ' '].includes(marker)) return `<div class="local-hunk">${esc(line)}</div>`;
      return `<div class="code-row ${marker === '+' ? 'add' : marker === '-' ? 'del' : 'context'}"><span>${marker === '+' ? '' : oldLine++}</span><span>${marker === '-' ? '' : newLine++}</span><span>${marker}</span><code>${esc(line.slice(1))}</code></div>`;
    }).join('');
    return `${lines.length > visible ? `<p class="notice warning">仅预览前 ${visible} 行，共 ${lines.length} 行；剩余内容未显示。</p>` : ''}${rows}`;
  }
  function localNavigator() {
    const { tab, snapshot, navigators } = localGit;
    if (!navigators[tab]) {
      const index = indexLocalFiles(tab === 'diff' ? snapshot.files : snapshot.headPaths.map((path) => ({ path })));
      navigators[tab] = {
        index, expanded: new Set(), filter: '',
        tree: { rows: index.folders, top: 0, cursor: 0, height: 30 },
        search: { rows: [], top: 0, cursor: 0, height: 46 },
      };
    }
    return navigators[tab];
  }
  function localFileView(nav = localNavigator()) { return nav.filter.trim() ? nav.search : nav.tree; }
  function localFileEntry(row, index, nav, view) {
    const tree = view === nav.tree;
    const folder = row.kind === 'folder', expanded = folder && nav.expanded.has(row.path);
    const selected = !folder && localGit.file?.kind === localGit.tab && localGit.file.path === row.path;
    const status = row.status && changeIcons[row.status]?.[0];
    const title = `${status ? `${status} · ` : ''}${row.path}${row.previousPath ? `\n原路径：${row.previousPath}` : ''}`;
    const position = tree ? `aria-level="${row.depth + 1}" aria-posinset="${row.position}" aria-setsize="${row.siblings}"`
      : `aria-posinset="${index + 1}" aria-setsize="${view.rows.length}"`;
    return `<div id="local-row-${index}" class="file-item local-file-entry ${selected ? 'selected' : ''}"
      data-action="local-activate-file-row" data-id="${index}" role="${tree ? 'treeitem' : 'option'}" ${position}
      ${folder ? `aria-expanded="${expanded}"` : `aria-selected="${selected}" ${localGit.busy ? 'aria-disabled="true"' : ''}`}
      style="padding-inline-start:${tree ? 6 + Math.min(6, row.depth) * 11 : 6}px" title="${esc(title)}">
      ${tree ? `<span class="local-tree-caret" aria-hidden="true">${folder ? expanded ? '▾' : '▸' : ''}</span>` : ''}
      ${folder ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M3 6h6l2 2h10v11H3Z"/></svg>' : fileIcon(row.status)}
      <span><strong>${esc(row.name)}</strong>${!tree && (row.parent || row.previousPath) ? `<small>${esc(row.parent || '仓库根目录')}</small>` : ''}</span>
      ${folder ? `<span class="local-tree-count"><span class="sr-only">文件数：</span>${row.count}</span>` : ''}</div>`;
  }
  function paintLocalFileWindow() {
    const list = document.getElementById('local-file-list');
    if (!list?.clientHeight) return;
    const nav = localNavigator(), view = localFileView(nav);
    view.top = list.scrollTop;
    if (document.activeElement === list && view.rows.length) {
      const first = Math.floor(view.top / view.height);
      const last = Math.ceil((view.top + list.clientHeight) / view.height) - 1;
      if (view.cursor < first || view.cursor > last) view.cursor = first;
    }
    const { start, end } = localFileWindow(view.rows.length, view.top, list.clientHeight, view.height);
    const windowRows = document.getElementById('local-file-window');
    const range = `${start}/${end}`;
    if (windowRows.dataset.range !== range) {
      windowRows.dataset.range = range;
      windowRows.style.top = `${start * view.height}px`;
      windowRows.innerHTML = view.rows.slice(start, end).map((row, i) => localFileEntry(row, start + i, nav, view)).join('');
    }
    const active = view.cursor >= start && view.cursor < end ? document.getElementById(`local-row-${view.cursor}`) : null;
    windowRows.querySelector('.cursor')?.classList.remove('cursor');
    if (active) {
      active.classList.add('cursor');
      list.setAttribute('aria-activedescendant', active.id);
    } else list.removeAttribute('aria-activedescendant');
  }
  function refreshLocalFileList() {
    const list = document.getElementById('local-file-list');
    if (!list || localGit.filesHidden) return;
    const nav = localNavigator(), view = localFileView(nav), searching = view === nav.search;
    list.setAttribute('role', searching ? 'listbox' : 'tree');
    list.setAttribute('aria-label', searching ? '文件搜索结果' : localGit.tab === 'diff' ? '变更文件目录' : '目标快照文件目录');
    list.style.setProperty('--local-file-row-height', `${view.height}px`);
    document.getElementById('local-file-sizer').style.height = `${view.rows.length * view.height}px`;
    delete document.getElementById('local-file-window').dataset.range;
    const count = document.getElementById('local-file-count');
    count.hidden = !searching;
    if (searching) count.textContent = `${view.rows.length} 个匹配文件`;
    const empty = document.getElementById('local-file-empty');
    empty.hidden = !!view.rows.length;
    empty.textContent = searching ? '没有符合条件的文件。' : '此快照没有可显示的文件。';
    document.getElementById('local-file-window').replaceChildren();
    list.scrollTop = view.top;
    paintLocalFileWindow();
  }
  function selectLocalFileRow(index) {
    const list = document.getElementById('local-file-list');
    const view = localFileView(), top = index * view.height;
    view.cursor = index;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (top + view.height > list.scrollTop + list.clientHeight) list.scrollTop = top + view.height - list.clientHeight;
    paintLocalFileWindow();
  }
  function activateLocalFileRow(index) {
    const nav = localNavigator(), view = localFileView(nav), row = view.rows[index];
    if (!row) { notify('所选条目不在当前文件列表中。'); return; }
    if (row.kind === 'file' && localGit.busy) { notify(localGit.busy); return; }
    document.getElementById('local-file-list').focus({ preventScroll: true });
    selectLocalFileRow(index);
    if (row.kind === 'file') return openLocalFile(row.index);
    if (nav.expanded.has(row.path)) nav.expanded.delete(row.path);
    else nav.expanded.add(row.path);
    view.rows = localFileRows(nav.index, nav.expanded, nav.filter);
    refreshLocalFileList();
  }
  function handleLocalFileKey(event) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const nav = localNavigator(), view = localFileView(nav);
    if (!view.rows.length) return;
    const { scrollTop, clientHeight } = event.target;
    const first = Math.min(view.rows.length - 1, Math.floor(scrollTop / view.height));
    const last = Math.max(first, Math.ceil((scrollTop + clientHeight) / view.height) - 1);
    const index = view.cursor >= first && view.cursor <= last ? view.cursor : first;
    const row = view.rows[index], step = Math.max(1, Math.floor(clientHeight / view.height));
    let next = index;
    switch (event.key) {
      case 'ArrowDown': next += 1; break;
      case 'ArrowUp': next -= 1; break;
      case 'Home': next = 0; break;
      case 'End': next = view.rows.length - 1; break;
      case 'PageDown': next += step; break;
      case 'PageUp': next -= step; break;
      case 'Enter':
      case ' ':
        event.preventDefault();
        void activateLocalFileRow(index);
        return;
      case 'ArrowRight':
      case 'ArrowLeft':
        if (view !== nav.tree) return;
        if (event.key === 'ArrowRight' && row.kind === 'folder') {
          if (!nav.expanded.has(row.path)) { event.preventDefault(); void activateLocalFileRow(index); return; }
          next += 1;
        } else if (event.key === 'ArrowLeft') {
          if (row.kind === 'folder' && nav.expanded.has(row.path)) { event.preventDefault(); void activateLocalFileRow(index); return; }
          if (row.parent) next = view.rows.findIndex((item) => item.kind === 'folder' && item.path === row.parent);
        }
        break;
      default: return;
    }
    event.preventDefault();
    selectLocalFileRow(Math.min(view.rows.length - 1, Math.max(0, next)));
  }
  function localCodeAnchor(grid) {
    const scroll = grid.querySelector('.local-code-scroll');
    if (!scroll?.scrollTop) return null;
    const top = scroll.scrollTop, rows = scroll.children;
    // Keep the first visible row in place when long lines reflow.
    let lo = 0, hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1, row = rows[mid];
      if (row.offsetTop + row.offsetHeight <= top) lo = mid + 1;
      else hi = mid;
    }
    const row = rows[lo];
    return row ? { scroll, row, offset: top - row.offsetTop } : null;
  }
  function syncLocalFileSplit(splitter, preferred = localGit.filesWidth, anchor = null) {
    const grid = splitter.parentElement;
    const { min, max, width } = localFileSplit(grid.clientWidth, preferred);
    const pixels = `${width}px`;
    if (grid.style.getPropertyValue('--local-files-width') !== pixels) {
      grid.style.setProperty('--local-files-width', pixels);
      if (anchor) anchor.scroll.scrollTop = anchor.row.offsetTop + Math.min(anchor.offset, anchor.row.offsetHeight - 1);
    }
    splitter.setAttribute('aria-valuemin', String(min));
    splitter.setAttribute('aria-valuemax', String(max));
    splitter.setAttribute('aria-valuenow', String(width));
    return width;
  }
  function resizeLocalFiles(splitter, preferred, anchor = localCodeAnchor(splitter.parentElement)) {
    const width = syncLocalFileSplit(splitter, preferred, anchor);
    localGit.filesWidth = preferred === null ? null : width;
  }
  function stopLocalFileDrag(event) {
    const drag = localFileDrag;
    if (!drag || (event && drag.id !== event.pointerId)) return;
    localFileDrag = null;
    drag.splitter.classList.remove('dragging');
    if (drag.splitter.hasPointerCapture(drag.id)) drag.splitter.releasePointerCapture(drag.id);
  }
  function localSnapshotView() {
    const { task: { repository: repo }, snapshot, tab, file, filesHidden, wrap } = localGit;
    const comparison = `${snapshot.baseRef} → ${snapshot.headRef}`;
    const selected = file?.kind === tab;
    const fileToggleLabel = filesHidden ? '展开文件栏' : '收起文件栏';
    return `<section class="local-snapshot" aria-label="固定比较快照">
      <header class="local-snapshot-bar">
        <button id="local-back" class="back" data-action="route" data-route="tasks">${icon('arrow')}返回审查任务</button>
        <p class="local-comparison" title="${esc(`${repo.name} · ${comparison}`)}"><strong>${esc(repo.name)}</strong> · ${esc(comparison)}</p>
        <span class="local-summary">${badge('只读')}<span>未执行审查 · ${snapshot.files.length} 个变更</span></span>
        <details class="local-snapshot-details"><summary class="button">快照详情</summary><div class="local-snapshot-popover">
          <dl class="local-revisions">
            <dt>目标提交</dt><dd><code>${esc(snapshot.headSha)}</code></dd>
            <dt>基线分支顶点</dt><dd><code>${esc(snapshot.baseTipSha)}</code></dd>
            <dt>实际比较基点（共同祖先）</dt><dd><code>${esc(snapshot.baseSha)}</code></dd>
          </dl><p class="muted">分支移动或工作树变化不改写这份已提交快照。未执行审查。</p>
        </div></details>
      </header>
      ${snapshot.warning ? `<p class="connection-banner" role="status">${esc(snapshot.warning)}</p>` : ''}
      <div class="local-snapshot-grid ${filesHidden ? 'files-hidden' : ''}"><aside id="local-files" class="local-files" ${filesHidden ? 'hidden' : ''}>
        <div class="segments" role="group" aria-label="查看内容">${[['diff', '变更 Diff'], ['source', '关联源码']].map(([id, label]) =>
          `<button id="local-tab-${id}" data-action="local-tab" data-id="${id}" class="${tab === id ? 'selected' : ''}" aria-pressed="${tab === id}">${label}</button>`).join('')}</div>
        <label class="sr-only" for="local-path-filter">搜索文件名或路径</label><input id="local-path-filter" type="search" placeholder="搜索文件名或路径…" value="${esc(localNavigator().filter)}">
        <p id="local-file-count" class="local-file-count muted" aria-live="polite" hidden></p>
        <div id="local-file-list" class="local-file-list" tabindex="0"><div id="local-file-sizer" role="presentation"><div id="local-file-window" role="presentation"></div></div></div>
        <p id="local-file-empty" class="muted file-empty" hidden></p>
      </aside><div id="local-file-splitter" class="local-file-splitter" role="separator" aria-label="调整文件栏宽度" aria-orientation="vertical" aria-controls="local-files" tabindex="0" title="拖动调整文件栏宽度，双击恢复默认" ${filesHidden ? 'hidden' : ''}></div>
      <button id="local-files-toggle" class="local-file-toggle" type="button" data-action="local-toggle-files" aria-controls="local-files" aria-expanded="${!filesHidden}" aria-label="${fileToggleLabel}" title="${fileToggleLabel}">${icon('arrow')}</button>
      <section class="local-code" aria-label="${tab === 'diff' ? '本地 Git Diff' : '目标提交源码'}">
        <header class="local-code-bar">
          <h2 title="${esc(selected ? file.path : '')}">${selected ? esc(file.path) : tab === 'diff' ? '变更 Diff' : '关联源码'}</h2>
          <button id="local-wrap-toggle" class="button" data-action="local-toggle-wrap" aria-pressed="${wrap}">长行换行</button></header>
        ${selected ? (file.error ? `<p class="notice warning" role="status">${esc(file.error)} 未检查此文件。</p>` : file.text === null ? '<p class="muted local-code-note">正在读取固定快照…</p>'
          : `<div class="local-code-caption">${tab === 'diff' ? '行号：基线 / 目标' : '行号：目标提交'}</div><div class="code-scroll local-code-scroll ${wrap ? 'wrap-lines' : ''}" tabindex="0" aria-label="代码行">${localCode(file)}</div>`)
          : `<p class="muted local-code-note">${tab === 'diff' && !snapshot.files.length ? '两个比较快照之间没有文件变化。' : filesHidden ? '展开文件栏后选择文件查看。' : '在左侧选择文件查看。'}</p>`}
      </section></div></section>`;
  }
  function localPreparationStatus() {
    const run = localGit?.run;
    if (!run) return '';
    return `<div class="local-preparation"><p role="status"><strong>${run.cancelling ? '正在取消准备…' : esc(localGit.busy)}</strong>
      <small class="muted">${esc(run.title)}</small></p>
      <button id="local-cancel-prepare" class="button" data-action="local-cancel-prepare" ${run.cancelling ? 'disabled' : ''}>取消准备</button></div>`;
  }
  function localReviewPage() {
    const { repo, base, head, busy, error } = localGit;
    const options = (ref) => '<option value="">请选择本地分支</option>' + repo.branches.map((name) =>
      `<option value="${esc(name)}" ${name === ref ? 'selected' : ''}>${esc(name)}</option>`).join('');
    return `<div class="page workflow-page">${pageHeader('NEW REVIEW', '新建审查', '固定本地分支的提交以便稍后查看。只读，不需要登录，不执行模型审查。')}
      ${reviewSourceSwitch()}<section class="workflow-card local-picker">
        <h2>本地 Git 仓库</h2><div class="local-repo-row"><p>${repo ? `<strong>${esc(repo.name)}</strong><br><span class="muted">${esc(repo.root)}</span>` : '<span class="muted">请选择 Git 工作树的根目录。</span>'}</p>
        <button id="local-choose" class="button ${repo ? '' : 'primary'}" type="button" data-action="local-choose" ${busy ? 'disabled' : ''}>${repo ? '更换本地仓库' : '选择本地仓库'}</button></div>
        ${repo ? `<form id="local-compare"><div class="local-branch-fields"><label for="local-base">基线分支<select id="local-base" required ${busy ? 'disabled' : ''}>${options(base)}</select></label>
          <label for="local-head">目标分支<select id="local-head" required ${busy ? 'disabled' : ''}>${options(head)}</select></label></div>
          ${repo.branches.length < 2 ? '<p class="notice warning">需要至少两个本地分支。此处不会自动拉取远端分支。</p>' : base && base === head ? '<p class="notice warning">请选择两个不同的分支。</p>' : ''}
          <div class="local-setup-actions"><button id="local-pin" class="button primary" type="submit" ${busy || !base || !head || base === head ? 'disabled' : ''}>创建任务并准备快照</button>
          ${localGit.snapshot ? '<button class="button" type="button" data-action="route" data-route="local-snapshot">返回已固定快照</button>' : ''}</div></form>` : ''}
        ${localPreparationStatus() || (busy ? `<p class="muted native-copy" role="status">${esc(busy)}</p>` : '')}
        ${error ? `<p class="notice warning" role="alert">${esc(error)}</p>` : ''}
      </section></div>`;
  }
  async function localResult(request) {
    const result = await desktop.localGit(request);
    if (!result.ok) throw new Error(result.error);
    return result.data;
  }
  async function refreshLocalTasks() {
    const request = ++localGit.taskListRequest;
    try {
      const data = await localResult({ kind: 'list-tasks' });
      if (data.kind !== 'tasks') throw new Error('未收到本地快照任务。');
      if (localGit.taskListRequest === request) Object.assign(localGit, { tasks: data.tasks, taskListError: '' });
    } catch (error) {
      if (localGit.taskListRequest === request) localGit.taskListError = error.message;
    }
  }
  async function localOperation(label, operation) {
    if (localGit.busy) return;
    localGit.busy = label;
    localGit.error = '';
    render();
    try { await operation(); } catch (error) {
      localGit.error = error.message;
    } finally {
      localGit.busy = '';
      render();
    }
  }
  function chooseLocalRepository() {
    return localOperation('等待选择本地仓库…', async () => {
      const data = await localResult({ kind: 'choose' });
      if (data.kind !== 'repository') throw new Error('未收到本地仓库信息。');
      if (!data.repository) return;
      Object.assign(localGit, { repo: data.repository, base: '', head: data.repository.currentBranch ?? '', id: '', snapshot: null, task: null, file: null, navigators: {} });
    });
  }
  function createLocalTask() {
    const { repo, base, head } = localGit;
    return prepareLocalTask({ kind: 'create-task', baseRef: base, headRef: head }, `${repo.name} · ${base} → ${head}`);
  }
  function openLocalTask(id) {
    const task = localGit.tasks?.find((candidate) => candidate.id === id);
    if (!task) return notify('找不到这项本地快照任务。');
    return prepareLocalTask({ kind: 'prepare-task', taskId: id }, `${task.repository.name} · ${task.baseRef} → ${task.headRef}`);
  }
  async function prepareLocalTask(request, title) {
    if (localGit.busy) return;
    const origin = state.route;
    const run = { id: crypto.randomUUID(), taskId: request.taskId, title, cancelling: false };
    localGit.run = run;
    await localOperation(request.kind === 'create-task' ? '正在固定提交并准备快照…' : '正在按原提交准备快照…', async () => {
      try {
        const data = await localResult({ ...request, runId: run.id });
        if (data.kind === 'cancelled') { notify('已取消快照准备。'); return; }
        if (data.kind !== 'snapshot') throw new Error('未收到固定快照。');
        Object.assign(localGit, { snapshot: data.snapshot, task: data.task, id: data.snapshotId, tab: 'diff', navigators: {}, file: null, filesHidden: false });
        if (state.route === origin && (origin === 'tasks' || reviewSource === 'local')) state.route = 'local-snapshot';
        else notify('快照已就绪，可到「审查任务」查看。');
      } finally {
        localGit.run = null;
        await refreshLocalTasks();
      }
    });
    document.getElementById('local-back')?.focus();
  }
  async function cancelLocalPrepare() {
    const run = localGit.run;
    if (!run || run.cancelling) return;
    run.cancelling = true;
    render();
    try {
      const data = await localResult({ kind: 'cancel-prepare', runId: run.id });
      if (data.kind !== 'cancel-requested') throw new Error('未收到取消快照准备的确认。');
    } catch (error) {
      notify(error.message);
      if (localGit.run === run) { run.cancelling = false; render(); }
    }
  }
  function openLocalFile(index) {
    if (localGit.busy) return;
    const { snapshot, tab } = localGit;
    const path = tab === 'diff' ? snapshot?.files[index]?.path : snapshot?.headPaths[index];
    if (!path) { notify('所选文件不在当前固定快照中。'); return; }
    const file = { kind: tab, path, text: null, error: '' };
    localGit.file = file;
    return localOperation('正在读取选中的文件…', async () => {
      try {
        const data = await localResult({ kind: tab, snapshotId: localGit.id, path });
        if (data.kind !== tab) throw new Error('返回的快照内容与所选查看方式不同。');
        file.text = data.text;
      } catch (error) {
        file.error = error.message;
      }
    });
  }
  function selectedSpec(id) { return desktopTarget(draft.baselines.get(id) ?? id); }
  function comparisonLabel(spec, head = spec.head) { return `目标 ${spec.branch} @ ${head} · 基线 ${spec.base} @ ${spec.baseHead}`; }
  function draftTargets() { return [...draft.targets].map(selectedSpec); }
  function draftCheckIds() { return draft.checks ?? desktopState.preferences.reviewPolicy.enabledChecks; }
  function targetChoice(spec) {
    const target = selectedSpec(spec.id);
    const alternatives = spec.kind === 'branch' ? desktopTargets.filter((item) => item.repo === spec.repo && item.branch === spec.branch && item.kind === 'branch') : [];
    const existing = state.pulls.some((pr) => pr.id === target.id);
    const title = target.kind === 'pr' ? `PR #${target.number} · ${target.title}` : `分支 ${target.branch}`;
    return `<div class="target-choice">
      <label class="repo-choice"><input type="checkbox" name="draft-target" value="${spec.id}" id="target-${spec.id}" ${draft.targets.has(spec.id) ? 'checked' : ''} ${existing ? 'disabled' : ''}><span><strong>${esc(title)}</strong><small>${esc(comparisonLabel(target))}</small></span></label>
      ${alternatives.length > 1 ? `<label class="target-base" for="base-${spec.id}">比较基线 <select id="base-${spec.id}" name="draft-base" data-target="${spec.id}" aria-label="${esc(`${spec.branch} 的比较基线`)}">${alternatives.map((item) => `<option value="${item.id}" ${item.id === target.id ? 'selected' : ''}>${esc(item.base)}</option>`).join('')}</select></label>` : ''}
      ${existing ? `<button type="button" class="text-button" data-action="open-pr" data-id="${target.id}">已加入 · 查看任务</button>` : ''}
    </div>`;
  }
  function newReviewPage() {
    if (reviewSource === 'local') return localReviewPage();
    const account = desktopState?.account;
    const online = account?.phase === 'connected';
    if (!desktopState || !online && !demoOnly) {
      const heading = desktopState?.login.github ? '连接 Copilot' : '登录 GitHub';
      return `<div class="page workflow-page">${pageHeader('GET STARTED', `${heading}或体验示例`, '跳过登录也可以体验示例；不会访问真实 GitHub 仓库。')}${reviewSourceSwitch()}
        <section class="connection-card"><h2>${heading}</h2><p class="muted native-copy">登录与连接状态可在左下角的账号菜单中查看。</p>
        <div class="native-actions onboarding-actions"><button class="button primary" data-action="open-account">${icon('link')}打开账号菜单</button>
        <button class="text-button" data-action="demo-only" ${!desktopState ? 'disabled' : ''}>跳过登录，体验示例</button></div></section></div>`;
    }
    const policy = desktopState.preferences.reviewPolicy, selected = draftTargets(), checks = draftCheckIds();
    const copilotStatus = badge(online ? 'Copilot 已连接' : '未连接 Copilot', online ? 'success' : '');
    return `<div class="page workflow-page">${pageHeader('NEW REVIEW', '新建审查', '选择仓库，再加入要比较的分支或 PR。可以一次提交多个目标。')}${reviewSourceSwitch()}
      <div class="workspace-access"><span>${copilotStatus} ${online ? esc(account.login) : '仅体验演示'}</span><span>${badge('示例仓库')} 未请求 GitHub 仓库权限</span></div>
      <form id="new-review-form" class="workflow-builder">
        <div class="workflow-card">
          <h2><span class="step-index">1</span> 选择仓库</h2>
          <div class="repo-options">${state.enabledRepos.map((repo) => `<label class="repo-option"><input id="choose-${repo}" type="checkbox" name="draft-repo" value="${repo}" ${draft.repos.has(repo) ? 'checked' : ''}><span>northstar/${repo}</span></label>`).join('')}</div>
          <h2 class="target-heading"><span class="step-index">2</span> 选择分支或 PR</h2>
          ${[...draft.repos].map((repo) => `<section class="target-group"><h3>northstar/${repo}</h3>${desktopTargets.filter((item) => item.repo === repo && !item.alternative).map(targetChoice).join('')}</section>`).join('') || '<div class="empty small"><p>先选择仓库，这里会列出可审查的示例目标。</p></div>'}
        </div>
        <div class="workflow-card review-config">
          <h2><span class="step-index">3</span> 核对审查项</h2>
          <p class="muted native-copy">沿用保存的规范 v${policy.revision}，可只调整本次的检查项。无论勾选什么，报告都应注明触发条件、影响和上下游证据。</p>
          ${desktopState.checkDefinitions.map((item) => `<label class="repo-choice"><input name="draft-check" id="draft-${item.id}" type="checkbox" value="${item.id}" ${checks.includes(item.id) ? 'checked' : ''}><span><strong>${esc(item.title)}</strong><small>${esc(item.description)}</small></span></label>`).join('')}
          <p class="muted native-copy">每项任务会记下对应的仓库规则和当前检查项；演示不会执行这些规则或调用模型。</p>
          <div class="workflow-submit"><span id="selection-count">已选 ${selected.length} 个目标</span><button type="submit" class="button primary" ${selected.length ? '' : 'disabled'}>${icon('play')}开始演示审查</button></div>
        </div>
      </form></div>`;
  }
  function localTaskCard(task) {
    const label = { ready: '快照已就绪', pending: '正在准备', cancelled: '准备已取消', interrupted: '准备已中断', failed: '准备失败' }[task.phase];
    const detail = task.phase === 'ready' ? `${task.fileCount} 个变更 · 未执行审查` : task.message;
    return `<button id="local-task-${task.id}" class="pr-card local-task-card" data-action="local-open-task" data-id="${task.id}"
      ${localGit.busy || task.phase === 'pending' ? 'disabled' : ''}><span class="pr-symbol">${icon('branch')}</span>
      <span class="pr-main"><span class="pr-meta" title="${esc(task.repository.root)}">${esc(task.repository.name)}<span>本地 Git · 只读</span></span>
      <strong class="task-comparison">${esc(`${task.baseRef} → ${task.headRef}`)}</strong>
      <span class="pr-sub task-comparison">基线顶点 ${esc(task.baseTipSha.slice(0, 12))} · 比较基点 ${esc(task.baseSha.slice(0, 12))} · 目标 ${esc(task.headSha.slice(0, 12))}</span></span>
      <span class="pr-state">${badge(label, task.phase === 'ready' || task.phase === 'pending' ? '' : 'medium')}
        ${detail ? `<small>${esc(detail)}</small>` : ''}
        ${task.phase !== 'pending' ? `<small>${task.phase === 'ready' ? '打开快照' : '按原提交重新准备'}</small>` : ''}</span>
      <span class="chevron" aria-hidden="true">›</span></button>`;
  }
  function reviewTasksPage() {
    const activeCount = state.pulls.filter((pr) => pr.review.phase === 'running').length;
    const waiting = state.pulls.filter((pr) => pr.review.phase === 'queued').length;
    const shown = state.pulls.filter((pr) => taskFilter === 'all' || (taskFilter === 'active' ? inFlight(pr) : !inFlight(pr)));
    const localTasks = localGit?.tasks ?? [];
    const localRows = localTasks.filter((task) => task.id !== localGit?.run?.taskId
      && (taskFilter === 'all' || (taskFilter === 'active' ? task.phase === 'pending' : task.phase !== 'pending'))).map(localTaskCard);
    const empty = localGit?.taskListError || localGit?.run ? '' : localGit && !localGit.tasks
      ? '<p class="muted" role="status">正在读取本地快照任务…</p>'
      : `<div class="empty"><h2>${localTasks.length || state.pulls.length ? '没有符合条件的任务' : '还没有审查任务'}</h2><p>${localTasks.length || state.pulls.length ? '切换筛选查看其他状态。' : '从左侧「新建审查」选择分支或 PR。'}</p></div>`;
    return `<div class="page workflow-page">${pageHeader('REVIEW TASKS', '审查任务', localGit ? '本地快照可重新打开；就绪仅表示可以查看代码。示例任务不会执行真实审查。' : '示例结果和修复进度保存在本机。')}
      <div class="queue-toolbar"><div class="segments" role="group" aria-label="筛选审查任务">${[['all', '全部'], ['active', '进行中'], ['finished', '结果与历史']].map(([id, label]) => `<button id="task-filter-${id}" data-action="task-filter" data-id="${id}" class="${taskFilter === id ? 'selected' : ''}" aria-pressed="${taskFilter === id}">${label}</button>`).join('')}</div><small class="muted">示例：运行 ${activeCount} 项 · 排队 ${waiting} 项 · 最多并行 ${desktopParallelism} 项。</small></div>
      ${localPreparationStatus()}
      ${localGit?.taskListError ? `<p class="notice warning" role="alert">${esc(localGit.taskListError)} <button class="text-button" data-action="local-reload-tasks">重新读取</button></p>` : ''}
      ${localGit?.error ? `<p class="notice warning" role="alert">${esc(localGit.error)}</p>` : ''}
      <section class="pr-list" aria-label="审查任务列表">${[...localRows, ...shown.map((pr) => {
        const spec = definition(pr), phaseId = pr.review.phase;
        const count = pr.findings.filter((f) => !['dismissed', 'fixed'].includes(f.status)).length;
        let detail = phaseId === 'running' ? stages[pr.review.stage] : phaseId === 'queued' ? '等待运行名额' : pr.review.message;
        if (current(pr)) detail = `${pr.findings.length} 条预设发现${count ? ` · ${count} 条待处置` : ''}${reviewed(state, pr) ? ' · 已记录结论' : ''}`;
        if (phaseId === 'stale') detail = '查看当前快照并复审';
        return `<button id="task-${pr.id}" class="pr-card" data-action="open-pr" data-id="${pr.id}"><span class="pr-symbol">${icon('branch')}</span><span class="pr-main"><span class="pr-meta">northstar/${esc(spec.repo)}<span>${esc(spec.kind === 'branch' ? '分支' : targetLabel(spec))} · 示例</span></span><strong>${esc(spec.title)}</strong><span class="pr-sub task-comparison">${esc(comparisonLabel(spec, pr.head))}</span></span><span class="pr-state">${badge(phase(pr), phaseId === 'ready' ? 'success' : inFlight(pr) ? 'purple' : 'medium')}<small>${esc(detail ?? '')}</small></span><span class="chevron" aria-hidden="true">›</span></button>`;
      })].join('') || empty}</section></div>`;
  }
  function inbox() {
    const pending = state.pulls.filter((p) => !reviewed(state, p)), rows = listPRs(state);
    return `<div class="page">${pageHeader('REVIEW INBOX', '把注意力放在值得审查的变更上', '先理解意图，再沿着代码与证据做判断。')}<div class="metrics"><div><span>等待你的审查</span><strong>${pending.length}<small>份 PR</small></strong></div><div><span>高风险变更</span><strong>${pending.filter((p) => definition(p).risk === 'high').length}<small>优先处理</small></strong></div><div><span>已记录的审查</span><strong>${state.records.length}<small>当前演示会话</small></strong></div></div><div class="queue-toolbar"><div class="segments" role="group" aria-label="PR 筛选">${[['pending', '待我审查'], ['all', '全部 PR'], ['high', '高风险']].map(([id, label]) => `<button class="${state.filter === id ? 'selected' : ''}" data-action="filter" data-id="${id}" aria-pressed="${state.filter === id}">${label}</button>`).join('')}</div><div class="search">${icon('search')}<input id="search" type="search" aria-label="搜索 PR" placeholder="搜索标题、仓库或 PR 编号" value="${esc(state.search)}"></div><select id="repo-filter" aria-label="筛选仓库"><option value="all">所有仓库</option>${[...new Set(specs.map((s) => s.repo))].map((repo) => `<option ${state.repo === repo ? 'selected' : ''}>${repo}</option>`).join('')}</select></div>${!state.connected ? '<div class="notice warning">连接已断开，当前只显示缓存示例；运行和发布需要恢复连接。</div>' : ''}<section class="pr-list" aria-label="待审查的 Pull Requests">${rows.map((pr) => {
      const spec = definition(pr), changed = spec.files.filter((f) => f.changed), additions = changed.reduce((n, f) => n + f.rows.filter((r) => r.kind === 'add').length, 0);
      return `<button class="pr-card" data-action="open-pr" data-id="${pr.id}"><span class="pr-symbol">${icon('branch')}</span><span class="pr-main"><span class="pr-meta">${spec.repo}<span>PR ${spec.number} · ${spec.age}</span></span><strong>${spec.title}</strong><span class="pr-sub"><span class="avatar tiny">${spec.author.at(-1).toUpperCase()}</span>${spec.author} · ${changed.length} 个变更文件 <span class="add-text">+${additions}</span><span class="muted">${spec.branch} → ${spec.base}</span></span></span><span class="pr-state">${badge(spec.risk === 'high' ? '高风险' : spec.risk === 'medium' ? '中风险' : '低风险', spec.risk)}${badge(reviewed(state, pr) ? '已记录审查' : phase(pr), pr.review.phase === 'ready' ? 'purple' : '')}</span><span class="chevron">›</span></button>`;
    }).join('') || '<div class="empty"><h2>没有匹配的 PR</h2><p>可以清空搜索，或切换到“全部 PR”。</p></div>'}</section><div class="queue-note">${icon('info')}所有仓库、PR 与时间均为虚构示例。初始有一份预设审查，其他 PR 可运行完整演示流程。</div></div>`;
  }
  function history() {
    return `<div class="page">${pageHeader('REVIEW HISTORY', '每一次判断，都有对应的快照', '记录保留审查摘要、采纳评论和当时的代码版本；新提交不会改写旧记录。')}<div class="record-list">${state.records.map((r) => {
      const pr = getPR(state, r.pr), spec = definition(pr);
      return `<button class="record-card" data-action="record" data-id="${r.id}">${icon('history')}<span><strong>${spec.title}</strong><small>${spec.repo} · PR ${spec.number} · ${esc(r.key)}<br>${r.comments.length} 条采纳评论 · ${new Date(r.at).toLocaleString('zh-CN')}</small></span>${badge(verdictLabel[r.verdict], r.verdict === 'approve' ? 'success' : r.verdict === 'changes' ? 'high' : 'purple')}</button>`;
    }).join('') || '<div class="empty"><h2>还没有审查记录</h2><p>从收件箱打开一份 PR，处理发现后完成审查。</p><button class="button primary" data-action="route" data-route="inbox">前往收件箱</button></div>'}</div></div>`;
  }
  function connections() {
    return `<div class="page">${pageHeader('CONNECTIONS', '连接仓库，而不是搬运代码', '示例连接仅管理本原型的访问状态，不读取账号、令牌或真实仓库。')}<section class="connection-card"><div class="connection-title"><span class="provider">${icon('branch')}</span><div><h2>GitHub · Northstar</h2><p>${state.connected ? '示例组织已连接 · 可运行审查和记录反馈' : '已断开 · 仍可浏览缓存的 PR'}</p></div>${badge(state.connected ? '演示连接正常' : '未连接', state.connected ? 'success' : 'medium')}</div><div class="connection-actions"><span>权限示意：读取 PR、代码与评论；发布审查。当前没有真实授权。</span><button class="button ${state.connected ? '' : 'primary'}" data-action="${state.connected ? 'disconnect' : 'connect'}">${state.connected ? '断开示例连接' : '连接 GitHub（演示）'}</button></div><h3>可审查的仓库</h3>${[...new Set(specs.map((s) => s.repo))].map((repo) => `<label class="repo-choice"><input type="checkbox" name="enabled-repo" value="${repo}" ${state.enabledRepos.includes(repo) ? 'checked' : ''} ${state.connected ? '' : 'disabled'}><span><strong>northstar/${repo}</strong><small>仅影响本原型的运行和发布权限，缓存记录不会删除。</small></span></label>`).join('')}</section></div>`;
  }
  function receiveDesktopState(next) {
    const pending = desktopState?.login.pending;
    desktopState = next;
    if (!next.login.github && accountLoginTarget === 'copilot') {
      accountLoginTarget = null;
      loginForm = null;
    }
    if (pending && !next.login.pending && !next.login.error) {
      if (accountLoginTarget === pending.target) accountLoginTarget = null;
      loginForm = null;
    }
  }
  async function desktopRequest(request) {
    desktopBusy = true; desktopError = ''; render();
    try {
      const result = await desktop.request(request);
      if (!result.ok) throw new Error(result.error);
      receiveDesktopState(result.state);
      if (!policyDraft || request.kind === 'save-policy') {
        policyDraft = clone(desktopState.preferences.reviewPolicy);
        policyDirty = false;
      }
      return result.state;
    } catch (error) {
      desktopError = error instanceof Error ? error.message : String(error);
      notify(desktopError);
      return null;
    } finally { desktopBusy = false; render(); }
  }
  function modelSelect(id, modelId) {
    const account = desktopState?.account;
    const models = account?.models ?? [];
    const connected = account?.phase === 'connected';
    const hasSelection = models.some((item) => item.id === modelId);
    const placeholder = modelId ? `${modelId}（${connected ? '不可用' : '待核对'}）` : connected ? '选择模型' : '待连接 Copilot';
    return `<select id="${id}" aria-describedby="${id}-help" ${!connected || !models.some((item) => item.enabled) ? 'disabled' : ''}>
      ${hasSelection ? '' : `<option value="" selected disabled>${esc(placeholder)}</option>`}
      ${models.map((item) => `<option value="${esc(item.id)}" ${item.id === modelId ? 'selected' : ''} ${item.enabled ? '' : 'disabled'}>${esc(item.name)}${item.enabled ? '' : ' · 未启用'}</option>`).join('')}
    </select>`;
  }
  function modelHint(modelId, connectedText) {
    const account = desktopState?.account;
    if (account?.phase !== 'connected') return modelId ? '已保留选择，连接 Copilot 后核对。' : '连接 Copilot 后可选择模型。';
    if (!account.models.some((item) => item.enabled)) return '当前 Copilot 账号没有可选模型。';
    if (modelId && !availableModel(account, modelId)) return '此模型对当前 Copilot 账号不可用，请重新选择。';
    return connectedText;
  }
  function modelDetails(modelId) {
    const model = availableModel(desktopState?.account, modelId);
    if (!model) return '';
    return `<details class="model-details"><summary>模型说明${model.notices.length ? ` · ${model.notices.length} 条提示` : ''}</summary>
      <p class="muted">来源：${esc(model.provider)} · ID ${esc(model.id)}</p>${model.notices.map((text) => `<p>${esc(text)}</p>`).join('')}</details>`;
  }
  function copilotAccountStatus() {
    const labels = { disconnected: '未连接', loading: '连接中', connected: '已连接', error: '连接失败' };
    const phase = desktopState?.account.phase;
    return [phase ? labels[phase] : desktopError ? '连接失败' : '正在连接', phase === 'connected' ? 'success' : ''];
  }
  function accountProviderRow(id, title, description, status, glyph, locked) {
    return `<div class="account-provider account-provider-${id}">
      <span class="account-icon">${icon(glyph)}</span>
      <div class="account-row-label"><div class="account-row-title"><strong>${title}</strong>${status ? badge(...status) : ''}</div>
        ${description ? `<small title="${esc(description)}">${esc(description)}</small>` : ''}</div>
      <button id="account-${id}-switch" type="button" class="button account-switch" data-action="account-login-view" data-id="${id}" aria-label="切换 ${title} 账号" ${locked ? 'disabled' : ''}>切换</button>
    </div>`;
  }
  function accountOverview() {
    const { login, account } = desktopState;
    const locked = desktopBusy || login.restoring || Boolean(login.pending);
    const connectionNotice = account.message && account.message !== desktopError && account.message !== login.error?.message
      ? `<p class="notice ${account.phase === 'error' ? 'warning' : ''}" role="status">${esc(account.message)}</p>` : '';
    return `${accountProviderRow('github', 'GitHub', `@${login.github}`, null, 'branch', locked)}
      ${accountProviderRow('copilot', 'Copilot', login.copilotOverride ? `独立账号 · @${login.copilotOverride}` : '', copilotAccountStatus(), 'code', locked)}
      ${loginNotice(login.error?.target ?? 'github')}${connectionNotice}
      ${accountMoreActions(account, login.copilotOverride, locked)}`;
  }
  function loginNotice(target) {
    const error = desktopState?.login.error;
    const message = desktopError || (error?.target === target ? error.message : '');
    const cancelled = error?.target === target && error.cancelled && !desktopError;
    return message ? `<p class="${cancelled ? 'muted' : 'notice warning'}" role="status">${esc(message)}</p>` : '';
  }
  function showCliLoginForm(target) {
    loginForm = { target, value: '' };
    desktopError = '';
    render();
    document.getElementById('github-cli-username').focus();
  }
  function loginOptions(target) {
    const login = desktopState?.login;
    if (login?.restoring || !login && !desktopError) return '<p role="status">正在读取本机登录状态…</p>';
    const pending = login?.pending;
    if (pending?.target === target) {
      const message = pending.saving ? '正在保存已确认的登录…' : pending.method === 'gh' ? '正在核对本机 GitHub CLI 账号…'
        : pending.method === 'gcm' ? '请在浏览器完成 GitHub 授权，成功后自动返回。'
        : pending.browserReady ? '请在浏览器完成 GitHub 授权，登录后自动返回。' : pending.message ?? '正在打开 GitHub 登录…';
      return `<div class="account-settings">${loginNotice(target)}<p role="status">${esc(message)}</p>
        ${pending.browserReady && pending.message ? `<p class="notice warning" role="status">${esc(pending.message)}</p>` : ''}
        ${pending.saving ? '' : `<div class="native-actions account-actions">
          ${pending.browserReady ? `<button type="button" id="github-reopen-login" class="button primary" data-action="desktop-reopen-login" ${desktopBusy ? 'disabled' : ''}>重新打开浏览器</button>` : ''}
          <button type="button" id="github-cancel-login" class="button" data-action="desktop-cancel-login" ${desktopBusy ? 'disabled' : ''}>取消登录</button>
        </div>`}
      </div>`;
    }
    const locked = desktopBusy || Boolean(pending) || !login;
    if (loginForm?.target === target) {
      return `<form id="github-cli-login" class="account-settings">
        ${loginNotice(target)}
        <label class="field-label" for="github-cli-username">本机 gh 用户名 <span class="muted">（可选）</span></label>
        <input id="github-cli-username" type="text" value="${esc(loginForm.value)}" placeholder="留空使用 gh 当前账号" maxlength="100" autocomplete="off" spellcheck="false" ${locked ? 'disabled' : ''}>
        <div class="native-actions account-actions">
          <button type="submit" class="button primary" ${locked ? 'disabled' : ''}>使用此账号</button>
          <button type="button" class="text-button" data-action="login-options">返回登录选项</button>
        </div>
      </form>`;
    }
    return `<div class="account-settings account-login">
      ${target === 'copilot' ? '<p class="muted">只切换 Copilot，GitHub 账号不变。</p>' : ''}
      ${loginNotice(target)}
      <div class="account-login-actions">
        ${login?.browserAvailable ? `<button type="button" id="github-browser-login" class="button primary" data-action="github-browser-login" data-id="${target}" ${locked ? 'disabled' : ''}>用 GitHub 登录</button>` : ''}
        ${login?.gcmAvailable ? `<button id="github-gcm-login" type="button" class="button ${login.browserAvailable ? '' : 'primary'}" data-action="confirm-gcm-login" data-id="${target}" ${locked ? 'disabled' : ''}>浏览器登录 · GCM</button>` : ''}
        ${login && !login.gcmAvailable ? `<div class="account-login-download">
          <p class="muted">未检测到 Git Credential Manager。</p>
          <a id="github-gcm-download" class="source-link" href="https://git-scm.com/install/windows" target="_blank" rel="noreferrer">官方下载（Git for Windows，含 GCM） ↗</a>
          <p class="muted">安装时保留 GCM，完成后重启应用。</p>
        </div>` : ''}
        <button type="button" id="github-cli-option" class="text-button account-login-cli" data-action="github-cli-option" data-id="${target}" ${locked ? 'disabled' : ''}>使用本机 GitHub CLI 账号</button>
      </div>
    </div>`;
  }
  function copilotAccountBusy() {
    return desktopBusy || desktopState?.account.phase === 'loading' || Boolean(desktopState?.login.pending);
  }
  function accountMoreActions(account, independent, locked) {
    const connected = account.phase === 'connected';
    const busy = copilotAccountBusy();
    return `<details id="account-more" class="account-more">
      <summary id="account-more-summary"><span aria-hidden="true">···</span> 更多操作</summary>
      <div class="account-more-actions">
        <button id="account-connect" type="button" class="text-button" data-action="desktop-connect" ${busy ? 'disabled' : ''}>${connected ? '刷新模型' : '重试连接'}</button>
        ${connected ? `<button id="account-disconnect" type="button" class="text-button" data-action="desktop-disconnect" ${busy ? 'disabled' : ''}>断开 Copilot 连接</button>` : ''}
        ${independent ? `<button id="account-follow-github" type="button" class="text-button" data-action="desktop-follow-github" ${busy ? 'disabled' : ''}>恢复跟随 GitHub</button>` : ''}
        <button id="account-sign-out" type="button" class="text-button" data-action="desktop-sign-out" ${locked ? 'disabled' : ''}>退出应用登录</button>
      </div>
      ${account?.host ? `<details id="account-connection-details" class="account-connection-details">
        <summary id="account-connection-summary">连接详情</summary>
        <p class="muted">${esc(account.host)}${account.authType ? ` · 认证来源 ${esc(account.authType)}` : ''}</p>
      </details>` : ''}
    </details>`;
  }
  function accountControl() {
    const login = desktopState?.login;
    const github = login?.github;
    const name = github ? `@${github}` : '登录 GitHub';
    const target = github ? accountLoginTarget : 'github';
    const title = !github ? '登录 GitHub' : target === 'github' ? '切换 GitHub 账号' : target === 'copilot' ? '切换 Copilot 账号' : '账号';
    return `<div class="account-control">
      <button id="account-trigger" type="button" class="account-trigger" data-action="toggle-account" aria-label="${esc(github ? `账号设置 · GitHub · ${name}` : name)}" aria-expanded="${accountOpen}" aria-controls="account-panel" title="${esc(github ? `GitHub · ${name}` : name)}">
        <span class="avatar">${github ? esc(github[0].toUpperCase()) : icon('branch')}</span><span class="account-label"><strong>${esc(name)}</strong>${github ? '<small>GitHub</small>' : ''}</span><span class="account-trigger-caret">${icon('arrow')}</span>
      </button>
      <section id="account-panel" class="account-popover${target ? '' : ' account-overview'}" aria-labelledby="account-panel-title" ${accountOpen ? '' : 'hidden'}>
        <div class="account-panel-heading">${github && target ? `<button id="account-back" type="button" class="text-button" data-action="account-login-view" aria-label="返回账号概览" ${desktopBusy || login.pending ? 'disabled' : ''}>${icon('arrow')}</button>` : ''}
          <h2 id="account-panel-title">${title}</h2><button id="account-close" type="button" class="text-button" data-action="close-account" aria-label="关闭账号菜单">${icon('close')}</button></div>
        ${target ? loginOptions(target) : accountOverview()}
      </section>
    </div>`;
  }
  function focusAccountPanel(preferred) {
    const control = preferred && document.getElementById(preferred);
    const firstAction = document.querySelector('#account-github-switch:not(:disabled), #github-browser-login:not(:disabled), #github-gcm-login:not(:disabled), #github-gcm-download, #github-cli-option:not(:disabled), #github-cancel-login:not(:disabled)');
    (control && !control.disabled ? control : firstAction ?? document.getElementById('account-close')).focus({ preventScroll: true });
  }
  function showAccountLogin(target) {
    const previous = accountLoginTarget;
    accountLoginTarget = target;
    loginForm = null;
    render();
    document.getElementById('account-panel').scrollTop = 0;
    focusAccountPanel(!target && previous ? `account-${previous}-switch` : null);
  }
  function setAccountOpen(open, focus = false) {
    accountOpen = open;
    if (open) {
      accountLoginTarget = desktopState?.login.pending?.target ?? null;
      render();
      if (focus) focusAccountPanel();
    } else {
      document.getElementById('account-panel').hidden = true;
      document.querySelectorAll('#account-panel details[open]').forEach((detail) => { detail.open = false; });
      document.getElementById('account-trigger').setAttribute('aria-expanded', 'false');
      if (focus) document.getElementById('account-trigger').focus({ preventScroll: true });
    }
  }
  function nativePolicy() {
    if (!desktopState || !policyDraft) return `<div class="page">${pageHeader('REVIEW POLICY', '审查规范尚未加载', '本机配置读取失败不会被默认值静默覆盖。')}<div class="notice warning">${esc(desktopError || '正在读取本机偏好…')}</div><button class="button" data-action="desktop-state">重新读取</button></div>`;
    return `<div class="page">${pageHeader('REVIEW POLICY', '固定核查基线，明确项目规则', '像 code style 一样管理配置，但语义审查需要证据和上下文，不保证像 lint 一样完全确定。')}<form id="policy-form" class="connection-card"><h2>通用报告基线</h2><ul class="policy-baseline"><li>明确代码位置、触发条件和实际影响。</li><li>检查上下游保障与反例，不把局部疑点直接报成 Bug。</li><li>区分缺陷、待核实与合理取舍；相同根因不重复报告。</li><li>格式与机械规则交给 lint；不能虚构已执行的测试或验证。</li></ul><h3>核查方向 · 可配置</h3>${desktopState.checkDefinitions.map((item) => `<label class="repo-choice"><input name="policy-check" type="checkbox" value="${item.id}" ${policyDraft.enabledChecks.includes(item.id) ? 'checked' : ''}><span><strong>${esc(item.title)}</strong><small>${esc(item.description)}</small></span></label>`).join('')}<label class="field-label" for="policy-repository">仓库级附加规则（当前为示例仓库）</label><select id="policy-repository">${[...new Set(specs.map((item) => `northstar/${item.repo}`))].map((repo) => `<option ${repo === policyRepository ? 'selected' : ''}>${repo}</option>`).join('')}</select><label class="field-label" for="policy-instructions">业务约束与团队约定</label><textarea id="policy-instructions" rows="6" placeholder="例如：金额以整数分存储；支付操作必须幂等；说明已有保障和适用路径。">${esc(policyDraft.repositoryInstructions[policyRepository] ?? '')}</textarea><p class="muted native-copy">本次 PR 的补充说明通过“审查上下文”提供。配置保存于当前电脑，不写入真实仓库。</p><div class="policy-actions"><span id="policy-state" class="muted">规范 v${desktopState.preferences.reviewPolicy.revision}${policyDirty ? ' · 修改未保存' : ' · 已保存'}</span><button type="submit" class="button primary" ${desktopBusy || !policyDirty ? 'disabled' : ''}>保存审查规范</button></div><div class="notice warning">本轮只验证配置的保存和读取。示例审查不执行自定义规则，也不调用真实模型；规则引擎接入后才会依据这份配置分析代码。</div></form></div>`;
  }
  function findingList(pr) {
    if (pr.review.phase === 'running') return `<div class="run-state"><div class="spinner"></div><h3>${stages[Math.min(pr.review.stage, 3)]}</h3><p>正在运行预设流程，不调用模型。</p><div class="progress"><span style="width:${(pr.review.stage + 1) * 25}%"></span></div></div>`;
    if (!['ready', 'limited'].includes(pr.review.phase) && !(pr.findings.length && (pr.review.phase === 'stale' || pr.task && !inFlight(pr)))) return `<div class="empty small"><span class="empty-icon">${icon('code')}</span><h3>${phase(pr)}</h3><p>${esc(pr.review.message ?? (pr.review.phase === 'queued' ? '等待运行名额。其他任务可以继续查看。' : '运行当前快照的审查后，会在这里展示发现、证据与建议。'))}</p></div>`;
    const selected = pr.findings.find((f) => f.id === pr.view.finding);
    return `${!current(pr) ? '<div class="notice warning">当前快照尚未复审。下方保留原始发现；请检查演示提交并复审，或重新运行审查。</div>' : pr.review.phase === 'limited' ? '<div class="notice warning">覆盖受限：新快照或自定义上下文没有真实分析。预设发现不代表自定义内容已验证，不能据此通过。</div>' : '<div class="review-ready">预设审查已完成<span>示例结果，不代表真实模型能力</span></div>'}<div class="finding-list">${pr.findings.map((f) => `<button class="finding-card ${f.id === pr.view.finding ? 'selected' : ''}" data-action="finding" data-id="${f.id}"><span class="severity-dot ${f.severity}"></span><span><strong>${f.title}</strong><small>${severityLabel[f.severity]} · ${statusLabel[f.status]}${pr.patches[f.id]?.validation === 'failed' ? ' · 检查失败' : ''}</small></span>${f.status === 'fixed' || f.status === 'dismissed' ? icon('check') : ''}</button>`).join('') || `<div class="empty small"><h3>${pr.review.phase === 'limited' ? '此快照没有可用分析' : '未发现可报告问题'}</h3><p>${pr.review.phase === 'limited' ? '没有对应的新快照分析，不能据此判断有无缺陷。' : '这是预设检查的结果，并非“代码没有缺陷”的保证。'}</p></div>`}</div>${selected ? findingDetail(pr, selected) : ''}`;
  }
  function findingDetail(pr, f) {
    const source = codeFiles(pr).find((item) => item.id === f.file), patched = pr.patches[f.id];
    const canAct = current(pr) ? '' : 'disabled';
    const hasChat = pr.task && pr.repairChats.some((item) => item.id === repairId(f));
    const chatButton = pr.task && (hasChat || !patched && f.status !== 'dismissed')
      ? `<button class="button primary" data-action="open-repair" data-id="${f.id}" ${hasChat || repairable(pr, f) ? '' : 'disabled'}>${icon('message')}${hasChat ? '继续修复 Chat' : '在 Chat 中修复'}</button>` : '';
    const actions = `<div class="finding-actions">${chatButton}${patched
      ? `${pr.task ? '' : `<button class="button primary" data-action="validate" data-id="${f.id}">检查当前演示提交并复审</button>`}<button class="button" data-action="undo" data-id="${f.id}">撤销此修复</button>`
      : f.status === 'dismissed' ? `<button class="button" data-action="reopen-finding" data-id="${f.id}" ${canAct}>重新核查</button>`
      : `${pr.task ? '' : `<button class="button primary" data-action="patch" data-id="${f.id}" ${canAct}>${icon('code')}预览修复建议</button>`}${f.status !== 'confirmed' ? `<button class="button" data-action="confirm" data-id="${f.id}" ${canAct}>${pr.task ? '采纳发现' : '采纳为评论'}</button>` : badge('已加入审查草稿', 'purple')}<button class="text-button" data-action="dismiss" data-id="${f.id}" ${canAct}>不采纳</button>`}</div>`;
    return `<article class="finding-detail"><div class="detail-title">${badge(severityLabel[f.severity], f.severity)}<span>${f.id} · ${statusLabel[f.status]}</span></div><h3>${f.title}</h3>
      ${f.status === 'fixed' ? '<div class="notice">演示提交已通过预设复审。下方保留原始发现，便于追溯。</div>' : ''}
      <p>${f.summary}</p><button class="source-link" data-action="evidence" data-file="${f.file}" data-line="${f.line}">${icon('file')}${source.path}:${f.line}</button>
      ${pr.task ? actions : ''}
      <section><h4>触发条件与影响</h4><p>${f.trigger}</p><p>${f.impact}</p></section>
      <section><h4>关联证据</h4>${f.evidence.map((e) => `<button class="evidence" data-action="evidence" data-file="${e.file}" data-line="${e.line}"><strong>${codeFiles(pr).find((x) => x.id === e.file).path}:${e.line}</strong><span>${e.text}</span></button>`).join('')}</section>
      <section><h4>已核查的保障与反例</h4><p>${f.counter}</p></section>
      ${f.reason ? `<div class="notice">不采纳依据：${esc(f.reason)}</div>` : ''}${pr.task ? '' : actions}</article>`;
  }
  function repairTitle(pr, id) { return definition(pr).findings.find((item) => repairId(item) === id).title; }
  function chatComposer(draft, repair = null) {
    const send = `<button class="button ${repair ? '' : 'primary'}" type="submit">发送</button>`;
    return `<form id="chat-form" ${repair ? 'class="repair-composer"' : ''}>
      <label class="sr-only" for="chat-input">向${repair ? '修复' : '审查'} Chat 提问</label>
      <textarea id="chat-input" required ${repair ? 'maxlength="2400"' : ''} placeholder="询问变更意图、当前问题或验证建议…" rows="${repair ? 2 : 3}">${esc(draft)}</textarea>
      ${repair ? `<div class="composer-actions"><label for="repair-model">模型</label>${modelSelect('repair-model', repair.model)}${send}</div>
        <p id="repair-model-help" class="muted">${modelHint(repair.model, '只影响此 Chat 后续发送 · 演示不调用模型')}</p>` : send}</form>`;
  }
  function chat(pr) {
    const repair = activeRepair(pr), spec = definition(pr);
    const selected = repair ? repairFinding(pr, repair) : pr.findings.find((f) => f.id === pr.view.finding);
    const scope = repair
      ? `<div class="chat-scope"><strong>${esc(repairTitle(pr, repair.id))}</strong><small>northstar/${esc(spec.repo)} · ${esc(targetLabel(spec))} · 当前快照 ${esc(pr.head)}</small>
        <p>规范 v${pr.task.policyRevision} · ${esc(pr.task.checks.join('、') || '仅通用报告基线')}</p>
        ${pr.task.instructions ? `<details><summary>共享的仓库规则</summary><p class="record-body">${esc(pr.task.instructions)}</p></details>` : ''}</div>
        ${pr.repairChats.length > 1 ? `<label class="field-label" for="repair-thread">切换已有修复任务</label><select class="repair-thread" id="repair-thread">${pr.repairChats.map((item) => `<option value="${esc(item.id)}" ${item.id === repair.id ? 'selected' : ''}>${esc(repairTitle(pr, item.id))}</option>`).join('')}</select>` : ''}`
      : '';
    const prompts = !pr.task || selected ? ['变更目的', '解释当前问题', '验证建议'] : [];
    const messages = repair ? repair.messages : pr.messages;
    const modelName = (id) => desktopState?.account.models.find((model) => model.id === id)?.name ?? id;
    const proposal = repair && repairSuggestion(pr, repair);
    const old = repair && messages.some((m) => m.key !== snapshotKey(pr));
    if (repair && repairable(pr, selected) && !proposal) prompts.unshift('生成修复建议');
    return `<div class="chat">${scope}<div class="notice">${icon('info')}${repair ? '修复对话只保存在本机，不调用模型。请勿输入真实代码或凭据。' : '离线 Chat 演示：只引用本 PR 的预设信息，不调用模型。'}</div>
      ${repair && !selected ? '<div class="notice warning">当前快照没有对应发现，只能查看历史对话，不能应用旧补丁。</div>'
        : old ? '<div class="notice warning">快照或上下文已变化。旧对话保留，旧补丁不能应用；如需修复，请基于当前结果重新生成。</div>' : ''}
      ${repair && selected ? modelDetails(repair.model) : ''}
      <div class="chat-prompts">${prompts.map((q) => `<button data-action="ask-preset" data-question="${q}">${q}</button>`).join('')}</div>
      <div class="messages">${messages.map((m) => `<div class="question">${esc(m.question)}</div><div class="response"><span class="ai-avatar">AI</span><div><small>${m.key === snapshotKey(pr) ? '当前上下文的预设回答' : '历史上下文回答 · 不适用于当前快照'}${m.model ? `<br>当轮模型偏好：${esc(modelName(m.model))}（未调用）` : ''}</small><p>${esc(m.response)}</p></div></div>`).join('') || '<p class="muted">此对话还没有消息。</p>'}
      ${proposal ? `<button class="button primary" data-action="chat-preview" data-id="${esc(proposal.proposal)}">${icon('code')}预览修复补丁</button>` : ''}</div>
      ${repair ? '' : chatComposer(pr.chatDraft)}</div>`;
  }
  function reviewHeader(pr, spec, files) {
    const task = pr.task;
    const pendingFix = task && Object.keys(pr.patches).length && (!current(pr) || pr.findings.some((f) => pr.patches[f.id] && f.status !== 'fixed'));
    const action = inFlight(pr) ? 'cancel-run' : pendingFix ? 'validate' : 'run';
    const disabled = action !== 'cancel-run' && (!state.connected || !state.enabledRepos.includes(spec.repo));
    const runLabel = action === 'cancel-run' ? (task ? '取消任务' : '取消审查')
      : action === 'validate' ? '检查并复审（演示）'
        : task ? '运行演示复审' : pr.review.phase === 'idle' ? '运行 AI 审查' : '重新审查';
    const runButton = task && current(pr) && !pendingFix ? '' : `<button id="run-review" class="button ${action === 'cancel-run' ? '' : 'primary'}" data-action="${action}" ${disabled ? 'disabled title="先恢复仓库连接"' : ''}>${icon(action === 'cancel-run' ? 'close' : 'play')}${runLabel}</button>`;
    const record = task && state.records.find((item) => item.key === snapshotKey(pr));
    return `<header class="pr-header">
      <div class="pr-topline"><button class="back" data-action="route" data-route="${task ? 'tasks' : 'inbox'}">${icon('arrow')}${task ? '返回审查任务' : '收件箱'}</button><span>northstar / ${spec.repo}</span>${badge(task && spec.kind === 'branch' ? '分支' : 'PR ' + spec.number, 'purple')}${task ? badge(phase(pr)) : `<span class="muted">示例快照 ${esc(pr.head)}</span>`}</div>
      <div class="pr-heading"><div><h1>${spec.title}</h1>${task ? `<p class="task-comparison">${esc(comparisonLabel(spec, pr.head))}</p>` : `<p><span class="avatar tiny">${spec.author.at(-1).toUpperCase()}</span>${spec.author}<span class="branch">${spec.branch}</span> → <span class="branch">${spec.base}</span></p>`}</div>
      <div class="pr-actions"><button class="button" data-action="context">${icon('file')}${task ? '范围与规则' : '审查上下文'}${pr.context ? ' · 已补充' : ''}</button>${runButton}
      ${record ? `<button class="button" data-action="record" data-id="${esc(record.id)}">查看审查结论</button>` : `<button id="finish-review" class="button" data-action="publish" ${current(pr) ? '' : 'disabled'}>${task ? '记录审查结论' : '完成审查'}${pr.findings.some((f) => f.status === 'confirmed') ? ` · ${pr.findings.filter((f) => f.status === 'confirmed').length}` : ''}</button>`}
      <details class="pr-more"><summary aria-label="${task ? '更多任务操作' : '更多 PR 操作'}">···</summary><button data-action="new-snapshot" ${inFlight(pr) ? 'disabled' : ''}>模拟新提交</button></details></div></div>
      <div class="intent">${icon('info')}<p>${spec.description}</p><span>${files.filter((f) => f.changed).length} 个变更文件 · ${files.filter((f) => !f.changed).length} 个关联上下文</span></div>
      ${task ? `<div class="native-review-boundary">${icon('info')}规范 v${task.policyRevision} · ${task.checks.length} 项配置检查 · 预设分析不调用模型、不执行所选规则。</div>` : ''}
    </header>`;
  }
  function reviewPage() {
    const pr = active(), spec = definition(pr), files = codeFiles(pr), fileView = files.find((item) => item.id === pr.view.file);
    const rows = pr.view.code === 'source' || !fileView.changed ? fileView.rows.filter((r) => r.kind !== 'del') : fileView.rows;
    const visibleFiles = files.filter((f) => f.changed === (pr.view.files === 'changed'));
    const finding = pr.findings.find((f) => f.id === pr.view.finding);
    const repair = pr.view.tab === 'chat' ? activeRepair(pr) : null;
    const body = rows.map((r) => `<div class="code-row ${pr.view.code === 'diff' && fileView.changed ? r.kind : 'context'} ${finding && finding.file === fileView.id && finding.line === r.n && r.kind !== 'del' ? 'target' : ''}" data-line="${r.n}"><span>${r.kind === 'add' ? '' : r.n}</span><span>${r.kind === 'del' ? '' : r.n}</span><span>${pr.view.code === 'diff' && fileView.changed ? r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : '' : ''}</span><code>${esc(r.text)}</code></div>`).join('');
    return `<div class="review-page">${reviewHeader(pr, spec, files)}
      ${!state.connected ? '<div class="connection-banner">示例仓库已断开：仅浏览缓存，不能运行或发布。</div>' : ''}
      <div class="review-grid"><aside class="file-pane"><div class="pane-title"><strong>代码导航</strong></div>
        <div class="segments file-tabs">${[['changed', '变更'], ['context', '上下文']].map(([id, title]) => `<button data-action="file-tab" data-id="${id}" class="${pr.view.files === id ? 'selected' : ''}">${title}</button>`).join('')}</div>
        <div class="file-list">${visibleFiles.map((f) => `<button class="file-item ${f.id === fileView.id ? 'selected' : ''}" data-action="file" data-id="${f.id}" title="${esc(f.changed ? `修改 · ${f.path}` : f.path)}">${fileIcon(f.changed ? 'modified' : null)}<span><strong>${f.path.split('/').at(-1)}</strong><small>${f.path.split('/').slice(0, -1).join('/')}</small></span></button>`).join('') || '<p class="muted file-empty">此变更没有额外上下文文件。</p>'}</div>
        <div class="file-bottom">审查绑定当前快照。<br>上下文文件不会混入变更清单。</div></aside>
        <section class="diff-pane" aria-label="Diff 与源码"><header class="diff-header"><strong title="${fileView.path}">${fileView.path}</strong>${!fileView.changed ? badge('关联上下文') : ''}
          <div class="segments">${[['diff', 'Diff'], ['source', '源码']].map(([id, title]) => `<button class="${pr.view.code === id ? 'selected' : ''}" data-action="code-mode" data-id="${id}">${title}</button>`).join('')}</div></header>
          <div class="diff-caption"><span>${fileView.changed ? '变更片段 · 非完整仓库文件' : '只读上下文片段'}</span><span>${Object.keys(pr.patches).length ? '包含演示修复提交 · 未写入 GitHub' : '缓存示例代码'}</span></div>
          <div class="code-scroll">${body}</div><footer class="diff-footer">${icon('branch')} ${esc(pr.head)}<span>示例代码 · 无真实文件写入</span></footer></section>
        <aside class="review-pane"><header class="review-tabs"><button id="findings-tab" class="${pr.view.tab === 'findings' ? 'active' : ''}" data-action="right-tab" data-id="findings" aria-pressed="${pr.view.tab === 'findings'}">${icon('alert')}审查发现 ${pr.findings.length}</button>${!pr.task || pr.repairChats.length ? `<button id="chat-tab" class="${pr.view.tab === 'chat' ? 'active' : ''}" data-action="right-tab" data-id="chat" aria-pressed="${pr.view.tab === 'chat'}">${icon('message')}${pr.task ? '修复 Chat' : '询问 AI'}</button>` : ''}</header>
          <div class="review-scroll">${pr.view.tab === 'findings' ? findingList(pr) : chat(pr)}</div>
          ${repair && repairFinding(pr, repair) ? chatComposer(repair.draft, repair) : ''}</aside></div></div>`;
  }
  function render() {
    persistWorkspace();
    stopLocalFileDrag();
    const focused = document.activeElement, focusId = focused?.id;
    const openAccountDetails = [...document.querySelectorAll('#account-panel details[id][open]')].map((detail) => detail.id);
    const selection = focused instanceof HTMLTextAreaElement || focused instanceof HTMLInputElement && ['search', 'text', 'url'].includes(focused.type) ? [focused.selectionStart, focused.selectionEnd] : null;
    const route = state.route, pageKey = route === 'pr' ? `pr/${state.active}` : route === 'new-review' ? `${route}/${reviewSource}`
      : route === 'local-snapshot' ? `${route}/${localGit.id}` : route;
    const positions = pageKey === renderedPage ? Object.fromEntries(['.page', '.code-scroll', '.review-scroll', '.file-list', '.account-popover'].map((key) => [key, document.querySelector(key)?.scrollTop || 0])) : {};
    renderedPage = pageKey;
    app.className = route === 'pr' || route === 'local-snapshot' ? 'focus-mode' : '';
    const content = route === 'new-review' ? newReviewPage() : route === 'local-snapshot' ? localSnapshotView() : route === 'tasks' ? reviewTasksPage() : route === 'pr' ? reviewPage()
      : route === 'connections' ? connections() : route === 'policy' && desktop ? nativePolicy() : route === 'history' ? history() : inbox();
    app.innerHTML = `${nav()}<div class="main-shell"><div class="demo-strip"><span><i></i>${localGit ? '本地 Git 只读 · GitHub PR、审查与修复仍为演示' : desktop ? '桌面原型 · 账号和模型真实；仓库、审查与修复为演示' : '交互演示 · 虚构工作区，未连接模型或 GitHub'}</span><span>${desktop ? 'Electron + Copilot SDK' : '研究驱动产品探索'}</span></div>${storageError ? `<div class="connection-banner" role="status">${esc(storageError)}</div>` : ''}<main id="main" tabindex="-1">${content}</main></div>`;
    if (state.route === 'pr' && !codeFiles(active()).find((f) => f.id === active().view.file).changed) {
      document.querySelector('[data-action="code-mode"][data-id="diff"]').disabled = true;
      document.querySelector('[data-action="code-mode"][data-id="diff"]').classList.remove('selected');
      document.querySelector('[data-action="code-mode"][data-id="source"]').classList.add('selected');
    }
    localFileResize?.disconnect();
    if (route === 'local-snapshot' && !localGit.filesHidden) {
      syncLocalFileSplit(document.getElementById('local-file-splitter'));
      refreshLocalFileList();
      localFileResize.observe(document.getElementById('local-file-list'));
    }
    for (const id of openAccountDetails) {
      const detail = document.getElementById(id);
      if (detail) detail.open = true;
    }
    for (const [key, top] of Object.entries(positions)) { const el = document.querySelector(key); if (el) el.scrollTop = top; }
    const focusTarget = focusId && document.getElementById(focusId);
    if (focusTarget && !focusTarget.disabled) {
      focusTarget.focus({ preventScroll: true });
      if (selection) focusTarget.setSelectionRange(...selection);
    } else if (accountOpen && focused?.closest('#account-panel')) {
      focusAccountPanel(focused.closest('#account-more') ? 'account-more-summary' : null);
    }
  }
  function locate(line) {
    const pr = active(), finding = pr.findings.find((f) => f.id === pr.view.finding);
    const target = document.querySelector(`.code-row[data-line="${line ?? (finding?.file === pr.view.file ? finding.line : '')}"]:not(.del)`);
    const scroll = document.querySelector('.code-scroll');
    if (target && scroll) { scroll.querySelectorAll('.located').forEach((el) => el.classList.remove('located')); target.classList.add('located'); scroll.scrollTop += target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - scroll.clientHeight / 3; }
    else if (scroll) scroll.scrollTop = 0;
  }
  function runReview(id) {
    const pr = getPR(state, id);
    try {
      if (pr.task) { requeueDesktopTask(state, id); startDesktopQueue(); return; }
      beginReview(state, id);
    } catch (error) { return notify(error.message); }
    render();
    void playReview(pr);
  }
  function startDesktopQueue() {
    const started = startQueuedReviews(state);
    if (dialog.open) persistWorkspace();
    else render();
    started.forEach((pr) => void playReview(pr));
  }
  async function playReview(pr) {
    const token = ++generation;
    runs.set(pr.id, token);
    for (let step = 0; step < stages.length; step++) {
      await new Promise((resolve) => setTimeout(resolve, 420));
      if (runs.get(pr.id) !== token) return;
      pr.review.stage = Math.min(step + 1, stages.length - 1);
      if (!dialog.open && (!pr.task || state.route === 'tasks' || state.route === 'pr' && state.active === pr.id)) render();
    }
    let message;
    try {
      completeReview(pr);
      message = pr.review.phase === 'limited' ? '演示完成，但此快照或自定义上下文没有真实分析，覆盖受限。' : '预设审查完成；没有调用模型或执行真实测试。';
    } catch (error) {
      pr.review.phase = pr.task ? 'failed' : 'stale';
      pr.review.message = message = error.message;
    } finally { runs.delete(pr.id); }
    if (pr.task) startDesktopQueue();
    else render();
    if (!pr.task || state.route === 'pr' && state.active === pr.id) notify(message);
  }
  function patchDialog(pr, id, key) {
    const preview = repairPreview(pr, id, key), f = findingById(pr, id), spec = definition(pr);
    const files = preview.files.map(({ path, before, after }) => `<section class="patch-file" aria-label="${esc(path)}"><h4>${esc(path)}</h4><div class="patch-label">当前代码</div><pre class="patch before">${esc(before)}</pre><div class="patch-label">建议修改</div><pre class="patch after">${esc(after)}</pre></section>`).join('');
    const checks = [...new Set(preview.members.map((member) => findingById(pr, member).tests))];
    modal('核对修复建议', `<p class="modal-intro">${esc(spec.repo)} · ${esc(targetLabel(spec))} · ${esc(pr.head)}</p><h3>${esc(f.title)}</h3>${pr.task ? `<p>${preview.files.length} 个文件 · 一份补丁</p>` : ''}
      ${files}<div class="notice"><strong>建议验证</strong>${checks.map((check) => `<p>${esc(check)}</p>`).join('')}</div><p class="muted">确认后会一起修改当前任务中的示例代码。不写入本地仓库、不提交或推送到 GitHub；应用后仍需要检查与复审。</p>`, `<button class="button" data-action="close">返回${pr.task ? ' Chat' : '审查'}</button><button class="button primary" data-action="apply-patch" data-id="${id}">${pr.task ? '应用到演示快照' : '生成演示提交'}</button>`);
    pendingPatch = preview;
  }
  function contextDialog(pr) {
    const spec = definition(pr), task = pr.task;
    const past = task ? state.records.filter((item) => item.pr === pr.id && item.key !== snapshotKey(pr)) : [];
    const rules = task ? `<p class="modal-intro">${esc(comparisonLabel(spec, pr.head))}</p><h3>已记录的配置 · v${task.policyRevision}</h3>
      <p>检查项：${esc(task.checks.join('、') || '无可选项，仍保留通用报告基线')}${task.model ? `<br>模型偏好：${esc(task.model)}` : ''}</p>
      ${task.instructions ? `<h3>仓库附加规则</h3><p class="record-body">${esc(task.instructions)}</p>` : ''}
      ${past.length ? `<h3>旧快照结论</h3>${past.map((item) => `<button type="button" class="button" data-action="record" data-id="${esc(item.id)}">${esc(item.key)} · ${verdictLabel[item.verdict]}</button>`).join('')}` : ''}
      <p class="muted">这份配置在创建任务时保存，设置变化不会改写旧任务。预设结果未执行这些规则或调用模型。</p>` : '';
    modal(task ? '审查范围与规则' : '审查上下文',
      `<form id="context-form">${rules}<h3>${task ? '示例变更意图' : 'PR 原始意图'}</h3><p>${spec.description}</p><ul>${spec.checks.map((c) => `<li>${c}</li>`).join('')}</ul><label class="field-label" for="context-input">本次补充说明 · 可选</label><textarea id="context-input" rows="5" ${inFlight(pr) ? 'disabled' : ''} placeholder="说明业务约束、预期行为或需要核查的边界…">${esc(pr.context)}</textarea><p class="muted">${inFlight(pr) ? '任务排队或运行时不能改动输入。' : '保存会使旧结果过期。此原型不分析任意文本；带补充说明的演示会明确标记覆盖受限。'}</p></form>`,
      `<button class="button" data-action="close">关闭</button>${inFlight(pr) ? '' : '<button class="button primary" type="submit" form="context-form">保存上下文</button>'}`);
  }
  function publishDialog(pr) {
    const accepted = pr.findings.filter((f) => f.status === 'confirmed');
    const spec = definition(pr), label = targetLabel(spec);
    const body = pr.notes ?? `审查 ${spec.repo} · ${label}（示例快照 ${pr.head}）。\n${accepted.length ? accepted.map((f) => `- ${f.title}：${f.summary}`).join('\n') : '当前没有已采纳的发现。'}\n\n边界：本次为离线预设审查，未执行真实模型分析或测试。`;
    modal('完成本次审查', `<form id="publish-form"><p class="modal-intro">${spec.repo} · ${esc(label)} · 当前快照 ${esc(pr.head)}</p>${pr.notesKey && pr.notesKey !== snapshotKey(pr) ? '<div class="notice warning">以下草稿来自旧上下文，请核对后再记录。</div>' : ''}<label class="field-label" for="verdict">审查结论</label><select id="verdict"><option value="changes">要求修改</option><option value="comment">仅记录意见</option><option value="approve">通过</option></select><label class="field-label" for="review-body">审查摘要</label><textarea id="review-body" rows="8" required>${esc(body)}</textarea><div class="publish-comments"><strong>${accepted.length} 条已采纳发现将随摘要记录</strong>${accepted.map((f) => `<p>${esc(f.title)} · ${codeFiles(pr).find((x) => x.id === f.file).path}:${f.line}</p>`).join('')}</div><p id="publish-reasons" class="notice warning" role="status" hidden></p><p class="muted">只记录到${pr.task ? '当前任务的本机历史' : '当前页面的审查历史'}，不发布到 GitHub，也不代表合并或远程批准。</p></form>`, '<button class="button" data-action="close">继续核对</button><button class="button primary" type="submit" form="publish-form">记录审查（演示）</button>');
    pendingPublish = snapshotKey(pr);
    refreshPublish();
  }
  function refreshPublish() {
    const reasons = publishGate(state, active(), document.getElementById('verdict').value, document.getElementById('review-body').value);
    const el = document.getElementById('publish-reasons'); el.textContent = reasons.join(' '); el.hidden = !reasons.length;
    document.querySelector('[form="publish-form"]').disabled = !!reasons.length;
  }
  function about() {
    const intro = desktop ? '当前原型是独立的 Electron 桌面应用，使用官方 Copilot SDK 读取真实账号与模型目录；不依赖 VS Code 扩展。审查工作流仍由调研驱动。' : '唯一预设方向：AI 代码审查。Web 团队工作台是本轮调研后的设计选择，不继承旧原型的桌面形态、仓库首页或布局限制。';
    const boundary = desktop ? '账号和模型目录真实；手动选择的本地 Git 分支可以只读查看。GitHub PR、审查结论、修复和检查仍为演示，未执行自定义规则或调用模型。真实本地源码不保存在示例任务中。' : '初始连接、PR、结果、问答、检查和发布均为虚构演示；内容仅保留在页面内存，刷新恢复初始示例。';
    const start = desktop ? '选择分支或 PR，批量发起独立审查任务。' : 'PR 收件箱帮助确定先看什么。';
    modal('这套原型从哪里来', `<p class="modal-intro">${intro}</p><h3>采用的产品主线</h3><ol><li>${start}</li><li>在 Diff 内核查发现，并按需读取关联上下文。</li><li>把采纳、不采纳、建议修改和验证区分开。</li><li>审查记录绑定快照，新提交需要复审。</li></ol><h3>官方依据</h3><ul class="sources"><li><a href="https://docs.coderabbit.ai/overview/pull-request-review" target="_blank" rel="noreferrer">CodeRabbit：PR / 增量审查、上下文与建议</a></li><li><a href="https://docs.devin.ai/work-with-devin/devin-review" target="_blank" rel="noreferrer">Devin Review：Diff、发现、代码库问答与修复</a></li><li><a href="https://docs.github.com/en/copilot/how-tos/use-copilot-agents/use-code-review?tool=webui" target="_blank" rel="noreferrer">GitHub Copilot：请求审查、严重级别、建议与重新审查</a></li>${desktop ? '<li><a href="https://docs.github.com/en/copilot/how-tos/copilot-sdk/auth/authenticate" target="_blank" rel="noreferrer">Copilot SDK：应用中的用户认证</a></li>' : ''}</ul><p class="muted">这些资料支持流程借鉴，不证明本原型的准确率。${boundary}</p>`, '<button class="button" data-action="close">关闭</button><button class="button" data-action="reset-confirm">重置演示</button>');
  }
  function chooseFinding(pr, finding) {
    pr.view.finding = finding.id;
    selectCodeFile(pr, finding.file);
  }
  function sendChat(pr, question) {
    answer(pr, question);
    const repair = activeRepair(pr);
    if (repair) repair.draft = '';
    else pr.chatDraft = '';
    render();
    if (pr.task) {
      const scroll = document.querySelector('.review-scroll');
      scroll.scrollTop = scroll.scrollHeight;
    }
  }
  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const button = target?.closest('[data-action]');
    if (accountOpen && !target?.closest('.account-control') && button?.dataset.action !== 'open-account') setAccountOpen(false);
    if (!button || button.disabled) return;
    if (button.tagName === 'A' && button.dataset.action) event.preventDefault();
    const { action, id } = button.dataset;
    if (desktop && action.startsWith('desktop-')) {
      const requests = { 'desktop-connect': 'connect', 'desktop-state': 'state', 'desktop-cancel-login': 'cancel-login',
        'desktop-reopen-login': 'reopen-login', 'desktop-disconnect': 'disconnect', 'desktop-follow-github': 'follow-github', 'desktop-sign-out': 'sign-out' };
      if (requests[action]) void desktopRequest({ kind: requests[action] });
      return;
    }
    try {
      if (action === 'close') { dialog.close(); pendingPatch = null; pendingPublish = null; gcmLoginTarget = null; if (desktop) render(); return; }
      if (action === 'theme') { document.documentElement.dataset.theme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'; render(); return; }
      if (action === 'about') return about();
      if (action === 'route') { state.route = button.dataset.route; render(); return; }
      if (localGit && action === 'local-cancel-prepare') return void cancelLocalPrepare();
      if (localGit && state.route === 'tasks') {
        if (action === 'local-open-task') return void openLocalTask(id);
        if (action === 'local-reload-tasks') return void refreshLocalTasks().then(() => { if (state.route === 'tasks') render(); });
      }
      if (localGit && state.route === 'new-review') {
        if (action === 'select-review-source') { reviewSource = id; render(); return; }
        if (action === 'local-choose') return void chooseLocalRepository();
      }
      if (localGit && state.route === 'local-snapshot') {
        if (action === 'local-tab') {
          if (localGit.tab !== id) { localGit.tab = id; render(); }
          return;
        }
        if (action === 'local-activate-file-row') return void activateLocalFileRow(Number(id));
        if (action === 'local-toggle-files') { localGit.filesHidden = !localGit.filesHidden; render(); return; }
        if (action === 'local-toggle-wrap') { localGit.wrap = !localGit.wrap; render(); return; }
      }
      if (action === 'account-login-view') { showAccountLogin(id ?? null); return; }
      if (action === 'confirm-gcm-login') {
        gcmLoginTarget = id;
        modal('通过 Git Credential Manager 登录',
          `<p class="modal-intro">GitHub 授权页显示 Git Credential Manager，会请求仓库、Gist 和工作流权限，比只读审查需要的权限更广。请核对后再授权。</p><p>${id === 'copilot' ? '只切换 Copilot，GitHub 主账号不变。' : ''}授权令牌只加密保存在此设备；登录不读取仓库内容、不调用模型。</p>`,
          '<button class="button" data-action="cancel-gcm-login">取消</button><button class="button primary" data-action="start-gcm-login">继续到 GitHub</button>');
        return;
      }
      if (action === 'start-gcm-login' || action === 'cancel-gcm-login') {
        const target = gcmLoginTarget;
        gcmLoginTarget = null;
        dialog.close();
        accountOpen = true;
        if (target && action === 'start-gcm-login' && !desktopBusy && desktopState?.login.gcmAvailable) {
          void desktopRequest({ kind: 'start-login', target, method: 'gcm', login: null });
        } else {
          render();
          document.getElementById('github-gcm-login')?.focus({ preventScroll: true });
        }
        return;
      }
      if (action === 'github-browser-login') {
        if (!desktopBusy && desktopState) void desktopRequest({ kind: 'start-login', target: id, method: 'browser', login: null });
        return;
      }
      if (action === 'github-cli-option') {
        showCliLoginForm(id);
        return;
      }
      if (action === 'login-options') {
        loginForm = null;
        desktopError = '';
        render();
        document.getElementById('github-cli-option')?.focus();
        return;
      }
      if (action === 'toggle-account' || action === 'open-account' || action === 'close-account') {
        setAccountOpen(action === 'open-account' || action === 'toggle-account' && !accountOpen, true);
        return;
      }
      if (action === 'demo-only') { demoOnly = true; render(); return; }
      if (action === 'task-filter') { taskFilter = id; render(); return; }
      if (action === 'filter') { state.filter = id; render(); return; }
      if (action === 'open-pr') { getPR(state, id); state.active = id; state.route = 'pr'; render(); locate(); return; }
      if (action === 'record') {
        const record = state.records.find((r) => r.id === id);
        if (!record) throw new Error('这份审查记录已不存在。');
        return modal('历史审查 · ' + verdictLabel[record.verdict], `<p class="muted">快照 ${esc(record.key)} · ${new Date(record.at).toLocaleString('zh-CN')}</p><pre class="record-body">${esc(record.body)}</pre><p>${record.comments.length} 条采纳评论。历史记录不代表新快照已通过。</p>`);
      }
      if (action === 'connect') return modal('连接 GitHub · 演示授权', '<p>正式产品会通过 GitHub App 授权仓库访问。本原型不索取账号或令牌。</p><div class="notice">点击继续只恢复 Northstar 示例组织的连接。</div>', '<button class="button" data-action="close">取消</button><button class="button primary" data-action="connect-confirm">授权并连接示例组织</button>');
      if (action === 'connect-confirm') { changeConnection(state, true); dialog.close(); render(); notify('示例连接已恢复，没有发生真实授权。'); return; }
      if (action === 'disconnect') return modal('断开示例连接', '<p>缓存 PR、已填写的内容和审查记录会保留，但运行和发布将暂时不可用。</p>', '<button class="button" data-action="close">取消</button><button class="button" data-action="disconnect-confirm">确认断开</button>');
      if (action === 'disconnect-confirm') { changeConnection(state, false); dialog.close(); render(); return; }
      if (action === 'reset-confirm') return modal('重置当前演示', `<p>这会清除${desktop ? '本机示例任务、演示修复、修复对话和审查结论' : '本页面内的输入、演示提交、聊天与记录'}，不影响真实仓库、GitHub 登录或审查规范。</p>`, '<button class="button" data-action="close">取消</button><button class="button primary" data-action="reset">确认重置</button>');
      if (action === 'reset') {
        runs.clear(); state = createState(!!desktop); dialog.close();
        draft.repos.clear(); draft.targets.clear(); draft.baselines.clear(); draft.checks = null;
        unreadableWorkspace = false;
        render();
        return;
      }
      const pr = active();
      if (action === 'run') return void runReview(pr.id);
      if (action === 'cancel-run') {
        cancelReview(pr); runs.delete(pr.id);
        if (pr.task) startDesktopQueue(); else render();
        notify('已取消，未把中断流程标为成功。');
        return;
      }
      if (action === 'context') return contextDialog(pr);
      if (action === 'file-tab') { pr.view.files = id; render(); return; }
      if (action === 'file') { selectCodeFile(pr, id); render(); locate(); return; }
      if (action === 'code-mode') { pr.view.code = id; render(); locate(); return; }
      if (action === 'right-tab') { pr.view.tab = id; render(); document.querySelector('.review-scroll').scrollTop = 0; return; }
      if (action === 'finding') { const f = findingById(pr, id); chooseFinding(pr, f); render(); locate(f.line); return; }
      if (action === 'evidence') { selectCodeFile(pr, button.dataset.file); render(); locate(Number(button.dataset.line)); return; }
      if (action === 'confirm' || action === 'reopen-finding') { decide(pr, id, action === 'confirm' ? 'confirmed' : 'open'); render(); return; }
      if (action === 'dismiss') return modal('记录不采纳的依据', `<form id="dismiss-form"><input type="hidden" name="finding" value="${id}"><label class="field-label" for="dismiss-reason">为什么这条发现不适用？</label><textarea id="dismiss-reason" required rows="5" placeholder="例如：上游已有哪个保障？适用范围在哪里？"></textarea><p class="muted">不采纳会保留原始发现与依据，不等同于代码已修复。</p></form>`, '<button class="button" data-action="close">取消</button><button class="button primary" type="submit" form="dismiss-form">记录不采纳</button>');
      if (action === 'open-repair') {
        const finding = findingById(pr, id);
        openRepairChat(pr, id);
        chooseFinding(pr, finding); pr.view.tab = 'chat'; render(); locate(finding.line);
        document.querySelector('.review-scroll').scrollTop = 0;
        document.getElementById('chat-tab').focus({ preventScroll: true });
        return;
      }
      if (action === 'chat-preview') {
        const repair = activeRepair(pr), proposal = repair && repairSuggestion(pr, repair);
        if (!proposal || proposal.proposal !== id) throw new Error('当前修复 Chat 的建议已经失效，请重新生成。');
        return patchDialog(pr, id, proposal.key);
      }
      if (action === 'patch') return patchDialog(pr, id);
      if (action === 'apply-patch') {
        connected(state, pr);
        if (!pendingPatch || pendingPatch.pr !== pr.id || pendingPatch.id !== id) throw new Error('修复预览已经失效。');
        applyPatch(pr, id, pendingPatch.token);
        if (pr.task) pr.view.tab = 'findings';
        dialog.close(); pendingPatch = null; render(); locate();
        if (pr.task) document.querySelector('.review-scroll').scrollTop = 0;
        notify('已应用到演示快照，仍待检查和复审。没有写入真实代码。');
        return;
      }
      if (action === 'validate') return modal('检查当前演示提交', `<form id="validate-form"><p>选择要演示的检查结果。不执行测试代码或 CI，不会把真实测试标为通过。</p><label class="field-label" for="validation-result">演示检查结果</label><select id="validation-result"><option value="passed">模拟检查通过，随后复审</option><option value="failed">模拟检查失败，保留问题与提交</option></select></form>`, '<button class="button" data-action="close">取消</button><button class="button primary" type="submit" form="validate-form">检查并复审（演示）</button>');
      if (action === 'undo') { undoPatch(pr, id); render(); notify('演示修复已撤销，当前快照需要重新审查。'); return; }
      if (action === 'new-snapshot') { updateSnapshot(pr); render(); document.querySelector('.review-scroll').scrollTop = 0; notify('已更新演示快照，旧发现不可沿用；新快照没有预设分析。'); return; }
      if (action === 'publish') return publishDialog(pr);
      if (action === 'ask-preset') return sendChat(pr, button.dataset.question);
    } catch (error) { notify(error.message); }
  });
  document.addEventListener('pointerdown', (event) => {
    const splitter = event.target;
    if (splitter.id !== 'local-file-splitter' || event.button !== 0 || localFileDrag) return;
    splitter.setPointerCapture(event.pointerId);
    localFileDrag = {
      splitter, id: event.pointerId, start: event.clientX, width: Number(splitter.getAttribute('aria-valuenow')),
      anchor: localCodeAnchor(splitter.parentElement),
    };
    splitter.classList.add('dragging');
    splitter.focus({ preventScroll: true });
    event.preventDefault();
  });
  document.addEventListener('pointermove', (event) => {
    const drag = localFileDrag;
    if (drag?.id === event.pointerId) resizeLocalFiles(drag.splitter, drag.width + event.clientX - drag.start, drag.anchor);
  });
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) document.addEventListener(event, stopLocalFileDrag);
  document.addEventListener('dblclick', (event) => {
    if (event.target.id === 'local-file-splitter') resizeLocalFiles(event.target, null);
  });
  window.addEventListener('blur', () => stopLocalFileDrag());
  window.addEventListener('resize', () => {
    const splitter = document.getElementById('local-file-splitter');
    if (splitter && !splitter.hidden) syncLocalFileSplit(splitter);
  });
  document.addEventListener('scroll', (event) => {
    if (event.target.id !== 'local-file-list' || localFileFrame) return;
    localFileFrame = requestAnimationFrame(() => { localFileFrame = 0; paintLocalFileWindow(); });
  }, { capture: true, passive: true });
  document.addEventListener('focusin', (event) => {
    if (event.target.id === 'local-file-list') paintLocalFileWindow();
  });
  document.addEventListener('input', (event) => {
    if (loginForm && event.target.id === 'github-cli-username') {
      loginForm.value = event.target.value;
      return;
    }
    if (event.target.id === 'local-path-filter') {
      const nav = localNavigator();
      nav.filter = event.target.value;
      if (nav.filter.trim()) Object.assign(nav.search, { rows: localFileRows(nav.index, nav.expanded, nav.filter), cursor: 0, top: 0 });
      refreshLocalFileList();
      return;
    }
    if (event.target.id === 'policy-instructions' && policyDraft) {
      policyDraft.repositoryInstructions[policyRepository] = event.target.value;
      policyDirty = true;
      document.getElementById('policy-state').textContent = `规范 v${desktopState.preferences.reviewPolicy.revision} · 修改未保存`;
      document.querySelector('#policy-form button[type="submit"]').disabled = desktopBusy;
      return;
    }
    if (event.target.id === 'search') { state.search = event.target.value; render(); }
    if (event.target.id === 'chat-input') {
      const pr = active(), repair = activeRepair(pr);
      if (repair) repair.draft = event.target.value;
      else pr.chatDraft = event.target.value;
    }
    if (event.target.id === 'review-body') { active().notes = event.target.value; active().notesKey = snapshotKey(active()); refreshPublish(); }
  });
  document.addEventListener('change', (event) => {
    const input = event.target;
    if (input.id === 'local-base' || input.id === 'local-head') {
      localGit[input.id === 'local-base' ? 'base' : 'head'] = input.value;
      render();
      return;
    }
    if (input.id === 'repair-model') {
      try {
        selectRepairModel(active(), input.value, desktopState?.account);
      } catch (error) { notify(error.message); }
      render();
      return;
    }
    if (input.id === 'repair-thread') {
      const pr = active(), repair = pr.repairChats.find((item) => item.id === input.value);
      if (!repair) { notify('找不到这项修复对话。'); return; }
      pr.view.repair = repair.id;
      const finding = repairFinding(pr, repair);
      if (finding) chooseFinding(pr, finding);
      render();
      document.querySelector('.review-scroll').scrollTop = 0;
      if (finding) locate(finding.line);
      return;
    }
    if (input.name === 'draft-repo') {
      if (input.checked) draft.repos.add(input.value);
      else {
        draft.repos.delete(input.value);
        for (const id of draft.targets) if (desktopTarget(id).repo === input.value) draft.targets.delete(id);
      }
      render();
      return;
    }
    if (input.name === 'draft-target') {
      if (input.checked) draft.targets.add(input.value);
      else draft.targets.delete(input.value);
      render();
      return;
    }
    if (input.name === 'draft-base') {
      const id = input.dataset.target;
      draft.baselines.set(id, input.value);
      if (state.pulls.some((pr) => pr.id === input.value)) draft.targets.delete(id);
      render();
      return;
    }
    if (input.name === 'draft-check') {
      draft.checks = [...document.querySelectorAll('[name="draft-check"]:checked')].map((check) => check.value);
      render();
      return;
    }
    if (event.target.id === 'policy-repository') { policyRepository = event.target.value; render(); return; }
    if (event.target.name === 'policy-check' && policyDraft) {
      policyDraft.enabledChecks = [...document.querySelectorAll('[name="policy-check"]:checked')].map((input) => input.value);
      policyDirty = true;
      render();
      return;
    }
    if (event.target.id === 'repo-filter') { state.repo = event.target.value; render(); }
    if (event.target.id === 'verdict') refreshPublish();
    if (event.target.name === 'enabled-repo') {
      try { toggleRepo(state, event.target.value, event.target.checked); } catch (error) { notify(error.message); }
      render();
    }
  });
  document.addEventListener('submit', (event) => {
    if (!(event.target instanceof HTMLFormElement)) return;
    event.preventDefault();
    const form = event.target;
    if (!form.reportValidity()) return;
    if (form.id === 'github-cli-login') {
      if (desktopState && !desktopBusy && loginForm) {
        void desktopRequest({ kind: 'start-login', target: loginForm.target, method: 'gh', login: loginForm.value.trim() || null });
      }
      return;
    }
    if (form.id === 'policy-form' && desktop && policyDraft) {
      void desktopRequest({ kind: 'save-policy', enabledChecks: policyDraft.enabledChecks, repositoryInstructions: policyDraft.repositoryInstructions })
        .then((result) => { if (result) notify('审查规范已保存到本机；示例分析未执行这些规则。'); });
      return;
    }
    try {
      if (form.id === 'local-compare') return void createLocalTask();
      if (form.id === 'new-review-form') {
        const { preferences, checkDefinitions } = desktopState;
        const checks = draftCheckIds();
        enqueueDesktopTasks(state, draftTargets().map((spec) => spec.id), {
          policy: preferences.reviewPolicy,
          checks: checkDefinitions.filter((check) => checks.includes(check.id)).map((check) => check.title),
        });
        draft.targets.clear(); draft.checks = null; taskFilter = 'all'; state.route = 'tasks';
        startDesktopQueue();
        document.getElementById('main').focus();
        return;
      }
      const pr = active();
      if (form.id === 'context-form') setContext(pr, document.getElementById('context-input').value);
      else if (form.id === 'dismiss-form') decide(pr, form.elements.namedItem('finding').value, 'dismissed', document.getElementById('dismiss-reason').value);
      else if (form.id === 'validate-form') { validatePatches(pr, document.getElementById('validation-result').value); dialog.close(); return void runReview(pr.id); }
      else if (form.id === 'publish-form') { publish(state, pr, document.getElementById('verdict').value, document.getElementById('review-body').value, pendingPublish); notify('审查结论已添加到历史，没有发布到 GitHub。'); }
      else if (form.id === 'chat-form') return sendChat(pr, document.getElementById('chat-input').value);
      else throw new Error('无法识别的表单，未保存。');
      dialog.close(); render();
    } catch (error) {
      let el = form.querySelector('.form-error');
      if (!el) { el = document.createElement('p'); el.className = 'form-error'; el.setAttribute('role', 'alert'); form.append(el); }
      el.textContent = error.message;
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.target.id === 'local-file-splitter' && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const widths = { Home: 'aria-valuemin', End: 'aria-valuemax', ArrowLeft: 'aria-valuenow', ArrowRight: 'aria-valuenow' };
      if (event.key === 'Enter' || Object.hasOwn(widths, event.key)) {
        const step = event.key === 'ArrowLeft' ? -16 : event.key === 'ArrowRight' ? 16 : 0;
        event.preventDefault();
        resizeLocalFiles(event.target, event.key === 'Enter' ? null : Number(event.target.getAttribute(widths[event.key])) + step);
        return;
      }
    }
    if (event.target.id === 'local-file-list' && event.key !== 'Escape') { handleLocalFileKey(event); return; }
    if (event.target.id === 'local-path-filter' && event.key === 'ArrowDown' && !event.isComposing) {
      event.preventDefault();
      document.getElementById('local-file-list').focus();
      return;
    }
    if (event.key === 'Escape') {
      if (dialog.open && gcmLoginTarget) { event.preventDefault(); dialog.querySelector('[data-action="cancel-gcm-login"]').click(); return; }
      if (dialog.open) { event.preventDefault(); dialog.close(); pendingPatch = null; pendingPublish = null; }
      else if (accountOpen) {
        event.preventDefault();
        const expanded = event.target instanceof Element ? event.target.closest('#account-panel details[open]')
          : null;
        const detail = expanded ?? document.querySelector('#account-more[open]');
        if (detail) { detail.open = false; detail.querySelector('summary').focus({ preventScroll: true }); }
        else setAccountOpen(false, true);
        return;
      }
      else document.querySelectorAll('details[open]').forEach((el) => { el.open = false; });
    }
    if (event.key === 'j' && state.route === 'pr' && !dialog.open && event.target instanceof Element && !event.target.closest('#account-panel') && !event.target.matches('input,textarea,select')) {
      const pr = active();
      if (pr.task && pr.view.tab !== 'findings') return;
      const index = pr.findings.findIndex((f) => f.id === pr.view.finding), next = pr.findings[(index + 1) % pr.findings.length];
      if (next) { chooseFinding(pr, next); render(); locate(); }
    }
  });
  window.addEventListener('error', (event) => notify(`原型脚本错误：${event.message}`));
  window.addEventListener('unhandledrejection', (event) => notify(`操作失败：${String(event.reason)}`));
  window.addEventListener('studio-error', (event) => notify(String(event.detail)));
  render();
  if (localGit) void refreshLocalTasks().then(() => { if (state.route === 'tasks') render(); });
  if (desktop) {
    desktop.onState((next) => {
      receiveDesktopState(next);
      if (!policyDraft) policyDraft = clone(next.preferences.reviewPolicy);
      render();
    });
    void desktopRequest({ kind: 'state' });
  }
}());
