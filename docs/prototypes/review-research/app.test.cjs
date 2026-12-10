const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createState, getPR, definition, listPRs, current, beginReview, cancelReview, completeReview,
  snapshotKey, decide, applyPatch, validatePatches, undoPatch, updateSnapshot, setContext,
  codeFiles, publishGate, publish, reviewed, changeConnection, toggleRepo, answer,
  enqueueDesktopTasks, requeueDesktopTask, startQueuedReviews, openRepairChat, selectRepairModel, repairSuggestion, repairPreview, serializeDemoWorkspace, restoreDemoWorkspace,
  indexLocalFiles, localFileRows, localFileWindow, localFileSplit,
} = require('./app.js');

function run(state, id) { beginReview(state, id); completeReview(getPR(state, id)); }

test('目录计数包含所有后代，搜索穿过折叠目录并可匹配改名前路径', () => {
  const index = indexLocalFiles([
    { path: 'docs/samples/Program.cs', status: 'modified' },
    { path: 'src/Program.cs', previousPath: 'legacy/entry.cs', status: 'renamed' },
    { path: 'docs/README.md', status: 'deleted' },
    { path: 'README.md', status: 'added' },
  ]);
  const expanded = new Set(['docs']);
  const rows = localFileRows(index, expanded, '');
  assert.deepEqual(rows.map(({ path, count }) => [path, count]), [
    ['docs', 2], ['docs/samples', 1], ['docs/README.md', undefined], ['src', 1], ['README.md', undefined],
  ]);
  assert.deepEqual(localFileRows(index, expanded, ' program.CS ').map(({ path, index }) => [path, index]), [
    ['docs/samples/Program.cs', 0], ['src/Program.cs', 1],
  ]);
  assert.equal(localFileRows(index, expanded, 'legacy/entry.cs')[0].status, 'renamed');
  assert.deepEqual(localFileRows(index, expanded, ''), rows);
});

test('连续滚动可到达 2,285 个变更的最后一项，不渲染整棵树或丢失快照索引', () => {
  const index = indexLocalFiles(Array.from({ length: 2285 }, (_, i) => ({ path: `src/sample-${i}.ts` })));
  const rows = localFileRows(index, new Set(['src']), '');
  const tail = localFileWindow(rows.length, 2285 * 30 - 4, 500, 30);
  assert.ok(tail.end - tail.start < 35);
  assert.equal(rows.slice(tail.start, tail.end).at(-1).index, 2284);
  const matches = localFileRows(index, new Set(), 'sample-');
  const tailSearch = localFileWindow(matches.length, matches.length * 46 - 500, 500, 46);
  assert.equal(matches.slice(tailSearch.start, tailSearch.end).at(-1).index, 2284);
  assert.ok(tailSearch.end - tailSearch.start < 30);
});

test('缩窄窗口时保住代码宽度，窗口变宽可恢复首选宽度', () => {
  const preferred = 510;
  assert.equal(localFileSplit(1100, preferred).width, preferred);
  assert.ok(700 - localFileSplit(700, preferred).width >= 360);
  assert.equal(localFileSplit(1100, preferred).width, preferred);
  assert.ok(localFileSplit(1100, -200).width >= 168);
});

test('PR 队列组合风险、仓库与搜索条件，不混用审查对象', () => {
  const state = createState();
  assert.equal(listPRs(state).length, 4);
  state.filter = 'high';
  assert.deepEqual(listPRs(state).map((pr) => pr.id), ['renewal', 'exports']);
  state.repo = 'billing-service';
  state.search = '218';
  assert.deepEqual(listPRs(state).map((pr) => pr.id), ['renewal']);
  getPR(state, 'renewal').notes = '只属于这份审查';
  assert.equal(getPR(state, 'exports').notes, null);
  assert.throws(() => getPR(state, 'missing'), /找不到/);
});

test('分析绑定快照，中断不能被当作有效结果或发布', () => {
  const state = createState(), pr = getPR(state, 'exports');
  assert.throws(() => decide(pr, 'R1', 'confirmed'), /当前快照/);
  beginReview(state, pr.id);
  assert.throws(() => updateSnapshot(pr), /先取消/);
  assert.throws(() => setContext(pr, '新要求'), /审查中/);
  cancelReview(pr);
  assert.equal(current(pr), false);
  assert.throws(() => completeReview(pr), /未把旧结果/);
  assert.ok(publishGate(state, pr, 'comment', '说明').some((r) => r.includes('完成')));
  run(state, pr.id);
  assert.equal(current(pr), true);
  assert.equal(pr.findings[0].file, 'export');
});

test('不采纳必须说明依据，原发现保留且可重新核查', () => {
  const pr = getPR(createState(), 'renewal');
  assert.throws(() => decide(pr, 'R1', 'dismissed', '  '), /说明/);
  decide(pr, 'R1', 'dismissed', '示例反证：此部署有已核实的外层去重。');
  assert.equal(pr.findings[0].status, 'dismissed');
  assert.match(pr.findings[0].reason, /外层去重/);
  decide(pr, 'R1', 'open');
  assert.equal(pr.findings[0].reason, '');
  assert.throws(() => decide(pr, 'R1', 'made-up'), /未知/);
});

test('修复创建演示提交并改变代码，不能直接宣称问题解决', () => {
  const state = createState(), pr = getPR(state, 'renewal');
  const other = getPR(state, 'exports'), otherCode = JSON.stringify(codeFiles(other));
  const oldHead = pr.head, token = snapshotKey(pr);
  applyPatch(pr, 'R1', token);
  assert.notEqual(pr.head, oldHead);
  assert.match(codeFiles(pr).find((f) => f.id === 'renewal').rows.find((r) => r.n === 35).text, /createOnce\(invoice.id/);
  assert.equal(pr.findings[0].status, 'patch-applied');
  assert.equal(current(pr), false);
  assert.equal(JSON.stringify(codeFiles(other)), otherCode);
  assert.ok(publishGate(state, pr, 'approve', '通过').length > 0);
});

test('旧修复预览拒绝写入变化后的快照，不部分改变状态', () => {
  const state = createState(), pr = getPR(state, 'renewal'), token = snapshotKey(pr);
  setContext(pr, '新的标准');
  run(state, pr.id);
  const before = JSON.stringify(pr);
  assert.throws(() => applyPatch(pr, 'R1', token), /快照已变化/);
  assert.equal(JSON.stringify(pr), before);
});

test('检查失败保留修复和问题；通过后必须重新审查才更新处置', () => {
  const state = createState(), pr = getPR(state, 'renewal');
  applyPatch(pr, 'R1', snapshotKey(pr));
  validatePatches(pr, 'failed');
  run(state, pr.id);
  assert.equal(pr.findings[0].status, 'confirmed');
  assert.equal(pr.patches.R1.validation, 'failed');
  validatePatches(pr, 'passed');
  assert.equal(pr.findings[0].status, 'confirmed');
  run(state, pr.id);
  assert.equal(pr.findings[0].status, 'fixed');
  assert.ok(publishGate(state, pr, 'approve', '通过').some((r) => r.includes('未闭合')));
});

test('新修复使旧检查失效，全部当前提交复审后才可通过', () => {
  const state = createState(), pr = getPR(state, 'renewal');
  applyPatch(pr, 'R1', snapshotKey(pr));
  validatePatches(pr, 'passed'); run(state, pr.id);
  applyPatch(pr, 'R2', snapshotKey(pr));
  assert.equal(pr.findings[0].status, 'patch-applied');
  run(state, pr.id);
  assert.notEqual(pr.findings[0].status, 'fixed');
  validatePatches(pr, 'passed'); run(state, pr.id);
  assert.deepEqual(pr.findings.map((f) => f.status), ['fixed', 'fixed']);
  assert.deepEqual(publishGate(state, pr, 'approve', '演示修复检查后通过。'), []);
  undoPatch(pr, 'R1');
  assert.equal(current(pr), false);
  assert.equal(pr.findings[0].status, 'open');
  assert.match(codeFiles(pr).find((f) => f.id === 'renewal').rows.find((r) => r.n === 35).text, /charges.create\(/);
});

test('自定义上下文明确受限，不能被预设分析包装成通过', () => {
  const state = createState(), pr = getPR(state, 'copy');
  setContext(pr, '必须满足这条尚未实际分析的新约束。');
  run(state, pr.id);
  assert.equal(pr.review.phase, 'limited');
  assert.ok(publishGate(state, pr, 'approve', '通过').some((r) => r.includes('覆盖受限')));
  assert.deepEqual(publishGate(state, pr, 'comment', '该新增上下文尚未分析。'), []);
});

test('新外部提交清除旧发现和修复，有不同输入但不伪造新的分析', () => {
  const state = createState(), pr = getPR(state, 'renewal'), before = JSON.stringify(codeFiles(pr));
  updateSnapshot(pr);
  assert.notEqual(JSON.stringify(codeFiles(pr)), before);
  assert.equal(pr.findings.length, 0);
  run(state, pr.id);
  assert.equal(pr.review.phase, 'limited');
  assert.equal(pr.findings.length, 0);
});

test('发布预览绑定快照，历史不被后续提交改写', () => {
  const state = createState(), pr = getPR(state, 'copy');
  run(state, pr.id);
  const token = snapshotKey(pr), record = publish(state, pr, 'approve', '本次预设检查没有可报告问题。', token);
  assert.equal(record.verdict, 'approve');
  assert.equal(reviewed(state, pr), true);
  assert.equal(listPRs(state).some((p) => p.id === pr.id), false);
  updateSnapshot(pr);
  assert.equal(reviewed(state, pr), false);
  assert.equal(state.records[0].key, token);
  assert.throws(() => publish(state, pr, 'approve', '旧结果', token), /预览已过期/);
});

test('只将采纳的发现作为评论记录，关键未决不妨碍有边界的评论', () => {
  const state = createState(), pr = getPR(state, 'renewal');
  decide(pr, 'R1', 'confirmed');
  decide(pr, 'R2', 'dismissed', '仅此演示中假定金额约定由调用方承担。');
  const record = publish(state, pr, 'changes', '请修复扣费幂等问题。', snapshotKey(pr));
  assert.deepEqual(record.comments.map((f) => f.id), ['R1']);
  assert.deepEqual(publishGate(state, pr, 'comment', '仍需处理未闭合问题。'), []);
  assert.ok(publishGate(state, pr, 'approve', '通过').length);
});

test('上下文改变后，旧历史不冒充当前有效审查', () => {
  const state = createState(), pr = getPR(state, 'copy');
  run(state, pr.id);
  publish(state, pr, 'comment', '原上下文的检查。', snapshotKey(pr));
  setContext(pr, '新增要求');
  assert.equal(reviewed(state, pr), false);
  assert.equal(state.records.length, 1);
});

test('断开或移除仓库阻止运行和发布，缓存与草稿保留', () => {
  const state = createState(), pr = getPR(state, 'renewal');
  pr.notes = '未发布的草稿';
  changeConnection(state, false);
  assert.throws(() => beginReview(state, pr.id), /未连接/);
  assert.ok(publishGate(state, pr, 'comment', '反馈').some((r) => r.includes('未连接')));
  assert.equal(pr.findings.length, 2);
  assert.equal(pr.notes, '未发布的草稿');
  changeConnection(state, true);
  toggleRepo(state, definition(pr).repo, false);
  assert.throws(() => beginReview(state, pr.id), /未连接/);
  toggleRepo(state, definition(pr).repo, true);
  beginReview(state, pr.id);
  assert.throws(() => changeConnection(state, false), /先结束/);
  assert.throws(() => toggleRepo(state, definition(pr).repo, false), /正在审查/);
});

test('问答保留 PR 上下文，未知问题明确说明没有真实模型', () => {
  const state = createState(), pr = getPR(state, 'renewal');
  assert.match(answer(pr, '变更目的'), /预设 PR 摘要/);
  assert.match(answer(pr, '解释当前问题'), /幂等/);
  assert.match(answer(pr, '验证建议'), /不会执行真实测试/);
  assert.match(answer(pr, '帮我设计一艘船'), /未调用模型/);
  const key = snapshotKey(pr);
  assert.equal(pr.messages[0].key, key);
  updateSnapshot(pr);
  assert.notEqual(snapshotKey(pr), key);
  assert.equal(pr.messages[0].key, key);
  assert.equal(getPR(state, 'exports').messages.length, 0);
  assert.throws(() => answer(pr, '   '), /请输入/);
});

function demoOptions() {
  return { policy: { revision: 3, repositoryInstructions: { 'northstar/billing-service': '以整数分存储' } },
    checks: ['正确性', '权限边界'] };
}

test('跨仓库批量提交是原子的，最多同时运行两项，取消一项不会影响其他任务', () => {
  const state = createState(true), options = demoOptions();
  assert.throws(() => enqueueDesktopTasks(state, ['renewal', 'missing'], options), /找不到/);
  assert.equal(state.pulls.length, 0);
  enqueueDesktopTasks(state, ['renewal', 'exports', 'retry'], options);
  assert.throws(() => enqueueDesktopTasks(state, ['copy', 'retry'], options), /不重复创建/);
  assert.throws(() => requeueDesktopTask(state, 'retry'), /不重复启动/);
  assert.deepEqual(startQueuedReviews(state).map((pr) => pr.id), ['renewal', 'exports']);
  const waiting = getPR(state, 'retry'), stopped = getPR(state, 'exports'), first = getPR(state, 'renewal');
  assert.equal(waiting.review.phase, 'queued');
  assert.throws(() => setContext(waiting, '其他输入'), /排队/);
  cancelReview(stopped);
  assert.throws(() => completeReview(stopped), /未把旧结果/);
  assert.deepEqual(startQueuedReviews(state), [waiting]);
  assert.equal(first.review.phase, 'running');
  completeReview(first);
  completeReview(waiting);
  assert.notEqual(first.findings[0].file, waiting.findings[0].file);
});

test('同一分支按不同基线比较，已存在的行为不重复报告；规则保留提交时的仓库快照', () => {
  const state = createState(true), options = demoOptions();
  enqueueDesktopTasks(state, ['retry', 'retry-release', 'renewal'], options);
  const target = getPR(state, 'retry'), alternate = getPR(state, 'retry-release'), other = getPR(state, 'renewal');
  options.checks.pop();
  options.policy.repositoryInstructions['northstar/billing-service'] = '之后变更的规则';
  assert.deepEqual(other.task, { policyRevision: 3, checks: ['正确性', '权限边界'], instructions: '以整数分存储', model: null });
  assert.equal(alternate.task.instructions, '');
  assert.equal(target.head, alternate.head);
  assert.notEqual(definition(target).baseHead, definition(alternate).baseHead);
  assert.equal(codeFiles(alternate)[0].rows.find((r) => r.n === 23).kind, 'context');
  startQueuedReviews(state).forEach(completeReview);
  assert.equal(target.findings.length, 1);
  assert.equal(alternate.findings.length, 0);
});

test('不同根因的修复 Chat 不混用对话，快照变化保留旧消息但禁用建议', () => {
  const state = createState(true);
  enqueueDesktopTasks(state, ['renewal', 'retry'], demoOptions());
  startQueuedReviews(state).forEach(completeReview);
  const pr = getPR(state, 'renewal'), other = getPR(state, 'retry');
  const before = codeFiles(pr);
  assert.throws(() => answer(pr, '生成修复建议'), /先从发现/);
  const first = openRepairChat(pr, 'R1');
  assert.match(answer(pr, '帮我修复当前问题'), /代码还没有改变/);
  const suggestion = repairSuggestion(pr, first);
  assert.equal(suggestion.proposal, 'R1');
  assert.deepEqual(codeFiles(pr), before);
  const second = openRepairChat(pr, 'R2');
  assert.deepEqual(second.messages, []);
  answer(pr, '生成修复建议');
  assert.equal(repairSuggestion(pr, second).proposal, 'R2');
  assert.strictEqual(openRepairChat(pr, 'R1'), first);
  assert.equal(first.messages.length, 1);
  assert.deepEqual(openRepairChat(other, 'R1').messages, []);

  updateSnapshot(pr);
  assert.equal(repairSuggestion(pr, first), undefined);
  assert.throws(() => repairPreview(pr, 'R1', suggestion.key), /快照已变化/);
  assert.throws(() => answer(pr, '验证建议'), /只能查看历史对话/);
  const restored = getPR(restoreDemoWorkspace(serializeDemoWorkspace(state)), 'renewal');
  assert.deepEqual(restored.repairChats.map((item) => item.messages[0].proposal), ['R1', 'R2']);
  assert.equal(repairSuggestion(restored, restored.repairChats[0]), undefined);
});

test('在同一修复 Chat 换模型只影响后续消息，存档保留各会话的选择', () => {
  const state = createState(true);
  enqueueDesktopTasks(state, ['renewal'], demoOptions());
  startQueuedReviews(state).forEach(completeReview);
  const pr = getPR(state, 'renewal'), first = openRepairChat(pr, 'R1');
  const account = { phase: 'connected', models: [{ id: 'initial-model', enabled: true }, { id: 'alternate-model', enabled: true }, { id: 'blocked-model', enabled: false }] };
  selectRepairModel(pr, 'initial-model', account);
  answer(pr, '生成修复建议');
  const original = repairSuggestion(pr, first);
  first.draft = '不要丢失草稿';
  selectRepairModel(pr, 'alternate-model', account);
  assert.equal(first.draft, '不要丢失草稿');
  assert.strictEqual(repairSuggestion(pr, first), original);
  assert.throws(() => selectRepairModel(pr, 'blocked-model', account), /未提供/);
  assert.throws(() => selectRepairModel(pr, 'alternate-model', { ...account, phase: 'signed-out' }), /未提供/);
  answer(pr, '验证建议');

  const second = openRepairChat(pr, 'R2');
  assert.equal(second.model, null);
  selectRepairModel(pr, 'initial-model', account);
  assert.strictEqual(openRepairChat(pr, 'R1'), first);
  assert.equal(first.model, 'alternate-model');
  assert.deepEqual(first.messages.map((message) => message.model), ['initial-model', 'alternate-model']);
  const restored = getPR(restoreDemoWorkspace(serializeDemoWorkspace(state)), 'renewal');
  assert.equal(restored.task.model, null);
  assert.deepEqual(restored.repairChats.map((chat) => chat.model), ['alternate-model', 'initial-model']);
  assert.deepEqual(restored.repairChats[0].messages.map((message) => message.model), ['initial-model', 'alternate-model']);
});

test('旧任务模型只用于恢复旧版对话，不预填新 Chat 或补写历史消息', () => {
  const state = createState(true);
  enqueueDesktopTasks(state, ['renewal'], demoOptions());
  startQueuedReviews(state).forEach(completeReview);
  const pr = getPR(state, 'renewal');
  openRepairChat(pr, 'R1');
  answer(pr, '解释当前问题');
  const stored = JSON.parse(serializeDemoWorkspace(state)), task = stored.tasks[0], chat = task.repairChats[0];
  task.task.model = 'review-model';
  delete chat.model;
  delete chat.messages[0].model;
  const restored = getPR(restoreDemoWorkspace(JSON.stringify(stored)), 'renewal');
  assert.equal(restored.task.model, 'review-model');
  assert.equal(restored.repairChats[0].model, 'review-model');
  assert.equal(restored.repairChats[0].messages[0].model, undefined);
  assert.equal(openRepairChat(restored, 'R2').model, null);
});

test('同根因的不同位置复用对话，跨文件补丁只应用或撤销一次', () => {
  const state = createState(true);
  enqueueDesktopTasks(state, ['renewal'], demoOptions());
  startQueuedReviews(state).forEach(completeReview);
  const pr = getPR(state, 'renewal'), finding = pr.findings[0], chat = openRepairChat(pr, 'R1');
  pr.findings.push({ ...finding, id: 'same-root-observation', file: 'renewal-test', fix: [finding.fix[1]] });
  assert.strictEqual(openRepairChat(pr, 'same-root-observation'), chat);
  const preview = repairPreview(pr, 'R1');
  assert.deepEqual(preview.files.map((file) => file.path), ['src/billing/renewal.ts', 'tests/billing/renewal.test.ts']);
  assert.match(preview.files[0].after, /createOnce/);
  assert.match(preview.files[1].after, /toHaveBeenCalledTimes\(1\)/);
  assert.equal(preview.files[1].after.split('\n').length, 1);
  pr.findings.pop();
  applyPatch(pr, 'R1', preview.token);
  assert.equal(pr.revision, 1);
  assert.equal(pr.findings[0].status, 'patch-applied');
  const testFile = codeFiles(pr).find((file) => file.id === 'renewal-test');
  assert.equal(testFile.changed, true);
  assert.match(testFile.rows.find((row) => row.kind === 'add').text, /toHaveBeenCalledTimes\(1\)/);
  pr.view.file = 'renewal-test';
  pr.view.files = 'changed';
  undoPatch(pr, 'R1');
  assert.equal(pr.revision, 2);
  assert.equal(codeFiles(pr).find((file) => file.id === 'renewal-test').changed, false);
  assert.equal(pr.view.files, 'context');
});

test('重启恢复示例结果和修复，但不会把退出时未完成的任务恢复为成功', () => {
  const state = createState(true);
  enqueueDesktopTasks(state, ['renewal', 'exports', 'retry'], demoOptions());
  startQueuedReviews(state);
  const pr = getPR(state, 'renewal');
  completeReview(pr);
  publish(state, pr, 'comment', '示例审查记录', snapshotKey(pr));
  applyPatch(pr, 'R1', snapshotKey(pr));
  const restored = restoreDemoWorkspace(serializeDemoWorkspace(state));
  assert.equal(restored.route, 'tasks');
  assert.deepEqual(restored.pulls.map((pr) => pr.review.phase), ['stale', 'cancelled', 'cancelled']);
  assert.deepEqual(codeFiles(restored.pulls[0]), codeFiles(pr));
  assert.equal(restored.pulls[0].patches.R1.validation, 'pending');
  assert.equal(restored.records[0].body, '示例审查记录');
  const corrupt = JSON.parse(serializeDemoWorkspace(state));
  corrupt.tasks[0].findings[0].id = 'foreign-finding';
  assert.throws(() => restoreDemoWorkspace(JSON.stringify(corrupt)), /存档格式无效/);
  const legacy = JSON.parse(serializeDemoWorkspace(state));
  delete legacy.tasks[0].repairChats;
  delete legacy.tasks[0].patches.R1.version;
  const restoredLegacy = getPR(restoreDemoWorkspace(JSON.stringify(legacy)), 'renewal');
  assert.match(codeFiles(restoredLegacy)[0].rows.find((row) => row.n === 35).text, /createOnce/);
  assert.equal(codeFiles(restoredLegacy).find((file) => file.id === 'renewal-test').changed, false);
});
