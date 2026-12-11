import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadConfig, loadTasks, root } from '../scripts/common.mjs';
import { inspectTaskFiles } from '../lib/files.mjs';

const module = await import('../lib/offline-ledger.mjs').catch(() => ({}));
const config = await loadConfig();
const tasks = await loadTasks();
const files = await inspectTaskFiles(tasks, root, config[2]);
const budget = { max_requests: 3, max_candidates: 3, max_attempts_per_task: 2 };
function setup(t, options = {}) {
  assert.equal(typeof module.OfflineLedger, 'function', '缺少持久化离线台账');
  const ledger = new module.OfflineLedger({ config, ...options });
  t.after(() => ledger.close());
  ledger.register(tasks, files, budget);
  return ledger;
}
function generated(ledger, taskId = tasks[0].task_id) {
  const attempt = ledger.createAttempt(taskId);
  ledger.approveAttempt(attempt.attempt_id, 'offline-tester');
  ledger.beginSubmission(attempt.attempt_id);
  ledger.recordSubmission(attempt.attempt_id, `mock-${attempt.attempt_id}`);
  ledger.transition(attempt.attempt_id, 'generated');
  return attempt;
}
function artifact(ledger, taskId = tasks[0].task_id) {
  const attempt = generated(ledger, taskId);
  return ledger.recordArtifact(attempt.attempt_id, { ...files[0], path: `outputs/${attempt.attempt_id}.png` });
}

test('台账对相同任务幂等登记，并拒绝更换指令覆盖历史', (t) => {
  const ledger = setup(t);
  assert.equal(ledger.register(tasks, files, budget).inserted, 0);
  assert.equal(ledger.snapshot().tasks.length, 3);
  const changed = structuredClone(tasks); changed[0].instruction = 'another instruction';
  assert.throws(() => ledger.register(changed, files, budget), /TASK_CONFLICT/);
});

test('登记冲突时整个批次回滚，跨批次同源不能跨划分', (t) => {
  const ledger = setup(t);
  const changed = structuredClone(tasks);
  changed.forEach((row, i) => { row.batch_id = 'second'; row.task_id = `second-${i}`; });
  changed[0].split = 'test';
  const metadata = files.map((row, i) => ({ ...row, task_id: `second-${i}` }));
  assert.throws(() => ledger.register(changed, metadata, budget), /SOURCE_CONFLICT/);
  assert.equal(ledger.snapshot().batches.length, 1);
});

test('数据库关闭重开后保留任务、预算和未知提交，第二连接不能重复创建尝试', async (t) => {
  assert.equal(typeof module.OfflineLedger, 'function', '缺少持久化离线台账');
  const directory = resolve(root, 'runtime-data/test-artifacts');
  await mkdir(directory, { recursive: true });
  const path = resolve(directory, `ledger-${randomUUID()}.sqlite`);
  const first = new module.OfflineLedger({ config, path });
  let attempt;
  try {
    first.register(tasks, files, budget);
    attempt = first.createAttempt(tasks[0].task_id);
    first.approveAttempt(attempt.attempt_id, 'tester');
    first.beginSubmission(attempt.attempt_id);
  } finally { first.close(); }
  const second = new module.OfflineLedger({ config, path });
  const third = new module.OfflineLedger({ config, path });
  t.after(() => { second.close(); third.close(); });
  assert.equal(second.register(tasks, files, budget).inserted, 0);
  assert.equal(second.snapshot().usage.reserved_requests, 1);
  assert.equal(second.recoveryPlan()[0].action, 'manual_reconcile');
  assert.throws(() => third.createAttempt(tasks[0].task_id), /ATTEMPT_BLOCKED/);
});

test('多次登记不能绕过批次任务上限或追加修改预算', (t) => {
  const ledger = setup(t);
  const extra = structuredClone(tasks);
  extra.forEach((row, index) => { row.task_id = `extra-${index}`; });
  const metadata = files.map((row, index) => ({ ...row, task_id: `extra-${index}` }));
  assert.throws(() => ledger.register(extra, metadata, budget), /BATCH_TASK_LIMIT/);
  assert.equal(ledger.snapshot().tasks.length, 3);
  assert.throws(() => ledger.register(tasks, files, { ...budget, max_requests: 2 }), /BATCH_CONFLICT/);
});

test('未批准不提交，提交后重入不会重复预留请求', (t) => {
  const ledger = setup(t);
  const attempt = ledger.createAttempt(tasks[0].task_id);
  assert.throws(() => ledger.beginSubmission(attempt.attempt_id), /INVALID_STATE/);
  ledger.approveAttempt(attempt.attempt_id, 'tester');
  ledger.beginSubmission(attempt.attempt_id);
  assert.throws(() => ledger.beginSubmission(attempt.attempt_id), /INVALID_STATE/);
  assert.equal(ledger.snapshot().usage.reserved_requests, 1);
  assert.throws(() => ledger.createAttempt(tasks[0].task_id), /ATTEMPT_BLOCKED/);
});

test('恢复分离待提交、未知提交、查询和下载，不自动重发', (t) => {
  const ledger = setup(t);
  const first = ledger.createAttempt(tasks[0].task_id);
  ledger.approveAttempt(first.attempt_id, 'tester');
  ledger.beginSubmission(first.attempt_id);
  assert.equal(ledger.recoveryPlan().find((row) => row.attempt_id === first.attempt_id).action, 'manual_reconcile');
  ledger.transition(first.attempt_id, 'unknown');
  assert.throws(() => ledger.beginSubmission(first.attempt_id), /INVALID_STATE/);
  const second = generated(ledger, tasks[1].task_id);
  assert.equal(ledger.recoveryPlan().find((row) => row.attempt_id === second.attempt_id).action, 'save_mock_result');
  const third = ledger.createAttempt(tasks[2].task_id);
  ledger.approveAttempt(third.attempt_id, 'tester'); ledger.beginSubmission(third.attempt_id);
  ledger.recordSubmission(third.attempt_id, `mock-${third.attempt_id}`);
  assert.equal(ledger.recoveryPlan().find((row) => row.attempt_id === third.attempt_id).action, 'poll_mock_job');
  assert.equal(ledger.snapshot().usage.reserved_requests, 3);
});

test('拒绝非法状态跳转和真实上游任务标识', (t) => {
  const ledger = setup(t);
  const attempt = ledger.createAttempt(tasks[0].task_id);
  assert.throws(() => ledger.transition(attempt.attempt_id, 'approved'), /INVALID_STATE/);
  ledger.approveAttempt(attempt.attempt_id, 'tester'); ledger.beginSubmission(attempt.attempt_id);
  assert.throws(() => ledger.recordSubmission(attempt.attempt_id, 'real-job-001'), /MOCK_ONLY/);
  assert.equal(ledger.snapshot().attempts[0].status, 'submitting');
});

test('审核逐图决定，重复决定幂等，冲突决定拒绝', (t) => {
  const ledger = setup(t);
  const first = artifact(ledger);
  artifact(ledger, tasks[1].task_id);
  const ticket = ledger.issueReview(first.artifact_id, 60);
  const input = { token: ticket.token, decision: 'approve', actor: 'tester', reason: 'fixture verification only' };
  const decided = ledger.decideReview(input);
  assert.equal(ledger.decideReview(input).review_id, decided.review_id);
  assert.throws(() => ledger.decideReview({ ...input, decision: 'reject' }), /REVIEW_ALREADY_CONSUMED/);
  assert.equal(ledger.exportRows().length, 1);
  assert.equal(ledger.snapshot().artifacts.filter((row) => row.status === 'review_pending').length, 1);
});

test('过期、撤换和伪造审核凭据不能批准结果', (t) => {
  let clock = 1000000;
  const ledger = setup(t, { now: () => clock });
  const first = artifact(ledger);
  const expired = ledger.issueReview(first.artifact_id, 1);
  clock += 1001;
  assert.throws(() => ledger.decideReview({ token: expired.token, decision: 'approve', actor: 'tester', reason: 'test' }), /REVIEW_EXPIRED/);
  const revoked = ledger.issueReview(first.artifact_id, 60);
  ledger.issueReview(first.artifact_id, 60);
  assert.throws(() => ledger.decideReview({ token: revoked.token, decision: 'approve', actor: 'tester', reason: 'test' }), /REVIEW_REVOKED/);
  assert.throws(() => ledger.decideReview({ token: 'invalid', decision: 'approve', actor: 'tester', reason: 'test' }), /INVALID_REVIEW/);
  assert.equal(ledger.exportRows().length, 0);
});

test('重做是新尝试，保留旧指令、结果和审核，旧票据不能批准新结果', (t) => {
  const ledger = setup(t);
  const first = artifact(ledger);
  const ticket = ledger.issueReview(first.artifact_id, 60);
  ledger.decideReview({ token: ticket.token, decision: 'redo', actor: 'tester', reason: 'new fixture needed' });
  const next = ledger.createAttempt(tasks[0].task_id, 'changed instruction');
  assert.notEqual(next.attempt_id, first.attempt_id);
  assert.equal(next.generation_instruction, 'changed instruction');
  assert.equal(ledger.snapshot().tasks[0].input.instruction, tasks[0].instruction);
  assert.throws(() => ledger.decideReview({ token: ticket.token, decision: 'approve', actor: 'tester', reason: 'old ticket' }), /REVIEW_ALREADY_CONSUMED/);
  assert.equal(ledger.exportRows().length, 0);
});

test('预算包括未完成和未知提交，超限不会改变状态或增加请求', (t) => {
  const ledger = setup(t);
  const first = artifact(ledger);
  const ticket = ledger.issueReview(first.artifact_id, 60);
  ledger.decideReview({ token: ticket.token, decision: 'redo', actor: 'tester', reason: 'redo fixture' });
  generated(ledger, tasks[1].task_id);
  generated(ledger, tasks[2].task_id);
  const next = ledger.createAttempt(tasks[0].task_id);
  ledger.approveAttempt(next.attempt_id, 'tester');
  assert.throws(() => ledger.beginSubmission(next.attempt_id), /BUDGET_EXCEEDED/);
  assert.equal(ledger.getAttempt(next.attempt_id).status, 'queued');
  assert.equal(ledger.snapshot().usage.reserved_requests, 3);
});

test('配置改变后不能用旧批次创建新尝试', async (t) => {
  const directory = resolve(root, 'runtime-data/test-artifacts');
  await mkdir(directory, { recursive: true });
  const path = resolve(directory, `config-${randomUUID()}.sqlite`);
  const first = new module.OfflineLedger({ config, path });
  first.register(tasks, files, budget);
  first.close();
  const changed = structuredClone(config);
  changed[1].preset_version = '0.2.0';
  const second = new module.OfflineLedger({ config: changed, path });
  t.after(() => second.close());
  assert.throws(() => second.createAttempt(tasks[0].task_id), /CONFIG_CHANGED/);
});

test('仅已审核通过结果有可追溯导出行，禁止生产导出', (t) => {
  const ledger = setup(t);
  const first = artifact(ledger);
  const second = artifact(ledger, tasks[1].task_id);
  for (const [row, decision] of [[first, 'approve'], [second, 'reject']]) {
    const ticket = ledger.issueReview(row.artifact_id, 60);
    ledger.decideReview({ token: ticket.token, decision, actor: 'tester', reason: 'fixture test' });
  }
  const rows = ledger.exportRows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].mode, 'simulation_only');
  assert.equal(rows[0].training_eligible, false);
  assert.equal(rows[0].instruction, tasks[0].instruction);
  assert.ok(rows[0].review_id && rows[0].attempt_id && rows[0].source_sha256);
  assert.throws(() => ledger.exportRows('production'), /MOCK_ONLY/);
  assert.equal(JSON.stringify(ledger.snapshot()).includes('token'), false);
});
