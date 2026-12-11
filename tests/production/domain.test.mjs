import test from 'node:test';
import assert from 'node:assert/strict';
import { ATTEMPT_STATES, createAttempt, transition, canTransition, holdsChargeRisk, isTerminal } from '../../lib/production/domain/attempt.mjs';
import { BudgetAccount } from '../../lib/production/domain/budget.mjs';
import { TokenBucket, ProviderSlots } from '../../lib/production/domain/limits.mjs';
import { classifyFailure, backoffMs, canQuery } from '../../lib/production/domain/retry.mjs';
import { defectRateUpperBound, zeroDefectSampleSize, evaluateGate, stratifiedSample } from '../../lib/production/domain/audit.mjs';
import { assertExportableRow, assertExportSet } from '../../lib/production/domain/export.mjs';

const baseAttempt = () => createAttempt({ attemptId: 'a1', taskId: 't1', attemptNo: 1, idempotencyKey: 'k1' });

test('尝试状态机拒绝非法跳转，unknown 必须凭证据离开', () => {
  const attempt = baseAttempt();
  assert.equal(canTransition('queued', 'submitted'), false);
  assert.throws(() => transition(attempt, 'generated'), /INVALID_STATE/);
  const submitting = transition(attempt, 'submitting');
  const unknown = transition(submitting, 'unknown');
  assert.throws(() => transition(unknown, 'submitted'), /UNKNOWN_REQUIRES_EVIDENCE/);
  const reconciled = transition(unknown, 'submitted', { evidence: { source: 'provider-query', at: 1 } });
  assert.equal(reconciled.state, 'submitted');
  assert.equal(holdsChargeRisk('unknown'), true);
  assert.equal(holdsChargeRisk('failed'), false);
  assert.equal(isTerminal('stored'), true);
  assert.equal(isTerminal('unknown'), false);
});

test('终态不可再流转，且状态集合与方案一致', () => {
  assert.deepEqual(ATTEMPT_STATES, ['queued', 'submitting', 'submitted', 'running', 'generated', 'stored', 'unknown', 'failed', 'cancelled']);
  const stored = transition(transition(baseAttempt(), 'submitting'), 'submitted');
  assert.throws(() => transition(stored, 'queued'), /INVALID_STATE/);
});

test('预算预留幂等、超限阻断、结算不得透支', () => {
  const budget = new BudgetAccount({ limitMicros: 1000, currency: 'USD' });
  budget.reserve('op-1', 600);
  assert.equal(budget.reserve('op-1', 600).state, 'reserved');
  assert.equal(budget.reservedMicros, 600);
  assert.throws(() => budget.reserve('op-1', 700), /OPERATION_CONFLICT/);
  assert.throws(() => budget.reserve('op-2', 500), /BUDGET_EXCEEDED/);
  assert.throws(() => budget.settle('op-1', 700), /SETTLE_EXCEEDS_RESERVATION/);
  budget.settle('op-1', 400);
  assert.equal(budget.reservedMicros, 0);
  assert.equal(budget.settledMicros, 400);
  assert.equal(budget.availableMicros, 600);
});

test('未确认未被接受时不得释放预算预留', () => {
  const budget = new BudgetAccount({ limitMicros: 100, currency: 'CNY' });
  budget.reserve('op-x', 30);
  assert.throws(() => budget.release('op-x'), /RELEASE_REQUIRES_EVIDENCE/);
  assert.equal(budget.reservedMicros, 30);
  budget.release('op-x', { confirmedNotAccepted: true });
  assert.equal(budget.reservedMicros, 0);
  assert.equal(budget.availableMicros, 100);
});

test('令牌桶按时间补充，不足时给出等待毫秒', () => {
  const bucket = new TokenBucket({ capacity: 2, refillPerMs: 1 / 1000, now: 0 });
  assert.deepEqual(bucket.take(2, 0), { ok: true, waitMs: 0 });
  const denied = bucket.take(1, 0);
  assert.equal(denied.ok, false);
  assert.equal(denied.waitMs, 1000);
  assert.equal(bucket.take(1, 1000).ok, true);
});

test('并发槽位：unknown 保守占用，释放必须对账', () => {
  const slots = new ProviderSlots({ max: 2 });
  slots.occupy('a', 'in_flight');
  slots.occupy('b', 'running');
  assert.throws(() => slots.occupy('c', 'in_flight'), /SLOT_LIMIT/);
  slots.transition('a', 'unknown');
  assert.throws(() => slots.transition('a', 'in_flight'), /UNKNOWN_REQUIRES_RECONCILIATION/);
  assert.throws(() => slots.release('a'), /UNKNOWN_REQUIRES_RECONCILIATION/);
  slots.release('a', { reconciled: true });
  assert.equal(slots.available, 1);
});

test('失败分类：只有确认未被接受的 429/连接失败可重发，其余先核实', () => {
  assert.equal(classifyFailure({ code: 'RATE_LIMITED', acceptance: 'not_accepted' }).action, 'retry_submission');
  assert.equal(classifyFailure({ code: 'RATE_LIMITED', acceptance: 'unknown' }).action, 'reconcile');
  assert.equal(classifyFailure({ code: 'SUBMIT_TIMEOUT', acceptance: 'unknown' }).action, 'reconcile');
  assert.equal(classifyFailure({ code: 'QUERY_FAILED' }).action, 'retry_query');
  assert.equal(classifyFailure({ code: 'DOWNLOAD_FAILED' }).action, 'retry_download');
  assert.equal(classifyFailure({ code: 'AUTH_FAILED' }).action, 'stop');
  assert.equal(classifyFailure({ code: 'RATE_LIMITED', acceptance: 'not_accepted', attemptsMade: 3, maxAttempts: 3 }).exhausted, true);
  assert.throws(() => classifyFailure({ code: 'SOMETHING_ELSE' }), /UNKNOWN_FAILURE_CODE/);
});

test('退避有上界，查询受次数与截止时间双重限制', () => {
  assert.equal(backoffMs({ attempt: 1 }), 5000);
  assert.equal(backoffMs({ attempt: 3 }), 20000);
  assert.equal(backoffMs({ attempt: 10 }), 30000);
  assert.equal(canQuery({ queriesMade: 0, queryLimit: 3, nowMs: 1, deadlineMs: 10 }).allowed, true);
  assert.deepEqual(canQuery({ queriesMade: 3, queryLimit: 3, nowMs: 1, deadlineMs: 10 }), { allowed: false, reason: 'QUERY_LIMIT' });
  assert.deepEqual(canQuery({ queriesMade: 0, queryLimit: 3, nowMs: 11, deadlineMs: 10 }), { allowed: false, reason: 'DEADLINE' });
});

test('抽检统计：零缺陷样本量与上界符合方案中的 299/598 结论', () => {
  assert.equal(zeroDefectSampleSize({ targetUpperBound: 0.01 }), 299);
  assert.equal(zeroDefectSampleSize({ targetUpperBound: 0.005 }), 598);
  assert.ok(Math.abs(defectRateUpperBound({ defects: 0, n: 299 }) - (1 - 0.05 ** (1 / 299))) < 1e-9);
  assert.equal(defectRateUpperBound({ defects: 100, n: 100 }), 1);
});

test('缺陷存在时上界升高，门槛判定随样本与缺陷变化', () => {
  const zero = defectRateUpperBound({ defects: 0, n: 1000 });
  const some = defectRateUpperBound({ defects: 5, n: 1000 });
  assert.ok(some > zero);
  assert.equal(evaluateGate({ defects: 0, n: 299, maxUpperBound: 0.01 }).decision, 'pass');
  assert.equal(evaluateGate({ defects: 1, n: 299, maxUpperBound: 0.01 }).decision, 'fail');
  assert.equal(evaluateGate({ defects: 0, n: 10, maxUpperBound: 0.01, minSample: 100 }).decision, 'insufficient');
});

test('分层抽样可复现且不超过各层总数', () => {
  const first = stratifiedSample({ strata: [{ key: 'train', total: 1000 }, { key: 'validation', total: 40 }], fraction: 0.01, seed: 7 });
  const second = stratifiedSample({ strata: [{ key: 'train', total: 1000 }, { key: 'validation', total: 40 }], fraction: 0.01, seed: 7 });
  assert.deepEqual(first, second);
  assert.equal(first.total, 11);
  assert.equal(first.strata[1].quota, 1);
  assert.equal(new Set(first.strata[0].indexes).size, first.strata[0].quota);
});

const eligibleRow = () => ({
  mode: 'production', artifact_id: 'art-1', attempt_id: 'att-1', task_id: 'task-1',
  source_id: 'src-1', source_group_id: 'grp-1', split: 'train', instruction: '将背景改为纯灰色。',
  review_id: 'rev-1', review_decision: 'approve', review_artifact_revision: 2, artifact_revision: 2,
  quality_policy_version: 'bg-v1', model_id: 'approved-model-1',
  source_sha256: 'a'.repeat(64), target_sha256: 'b'.repeat(64),
  source_upload_authorized: true, training_use_authorized: true, storage_state: 'stored', training_eligible: true,
});

test('导出准入拒绝模拟数据、旧 revision、未授权与未过质量门槛', () => {
  assert.equal(assertExportableRow(eligibleRow(), { policyPassed: true }), true);
  assert.throws(() => assertExportableRow({ ...eligibleRow(), mode: 'simulation_only' }, { policyPassed: true }), /MOCK_ONLY/);
  assert.throws(() => assertExportableRow(eligibleRow(), { policyPassed: false }), /QUALITY_GATE_BLOCKED/);
  assert.throws(() => assertExportableRow({ ...eligibleRow(), review_artifact_revision: 1 }, { policyPassed: true }), /STALE_REVIEW/);
  assert.throws(() => assertExportableRow({ ...eligibleRow(), review_revoked: true }, { policyPassed: true }), /REVIEW_REVOKED/);
  assert.throws(() => assertExportableRow({ ...eligibleRow(), training_use_authorized: false }, { policyPassed: true }), /TRAINING_NOT_AUTHORIZED/);
  assert.throws(() => assertExportableRow({ ...eligibleRow(), storage_state: 'pending' }, { policyPassed: true }), /ARTIFACT_NOT_STORED/);
  assert.throws(() => assertExportableRow({ ...eligibleRow(), training_eligible: false }, { policyPassed: true }), /NOT_ELIGIBLE/);
  assert.throws(() => assertExportableRow({ ...eligibleRow(), target_sha256: 'xyz' }, { policyPassed: true }), /INVALID_TARGET_HASH/);
});

test('导出整包拒绝同源跨划分与重复结果', () => {
  const rows = [eligibleRow(), { ...eligibleRow(), artifact_id: 'art-2', split: 'validation' }];
  assert.throws(() => assertExportSet(rows, { policyPassed: true }), /SOURCE_CONFLICT/);
  const duplicated = [eligibleRow(), { ...eligibleRow() }];
  assert.throws(() => assertExportSet(duplicated, { policyPassed: true }), /DUPLICATE_ARTIFACT/);
  const ok = assertExportSet([eligibleRow(), { ...eligibleRow(), artifact_id: 'art-2', source_id: 'src-2', source_group_id: 'grp-2', source_sha256: 'c'.repeat(64) }], { policyPassed: true });
  assert.deepEqual(ok, { count: 2, groups: 2 });
  assert.throws(() => assertExportSet([], { policyPassed: true }), /EMPTY_EXPORT/);
});
