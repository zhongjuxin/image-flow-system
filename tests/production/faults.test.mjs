import test from 'node:test';
import assert from 'node:assert/strict';
import { startFakeProvider } from './helpers/fake-provider.mjs';
import { createAttempt, transition, holdsChargeRisk } from '../../lib/production/domain/attempt.mjs';
import { BudgetAccount } from '../../lib/production/domain/budget.mjs';
import { ProviderSlots } from '../../lib/production/domain/limits.mjs';
import { classifyFailure } from '../../lib/production/domain/retry.mjs';

// 极简协调器：只把领域规则串起来，用于验证故障语义，不是生产执行引擎。
function createHarness({ budgetLimit, maxConcurrency = 2 }) {
  const budget = new BudgetAccount({ limitMicros: budgetLimit, currency: 'USD' });
  const slots = new ProviderSlots({ max: maxConcurrency });
  const attempts = new Map();
  const outbox = [];

  return {
    budget, slots, attempts, outbox,
    plan({ taskId, attemptNo = 1, estimateMicros }) {
      const attempt = createAttempt({ attemptId: `${taskId}#${attemptNo}`, taskId, attemptNo, idempotencyKey: `idem-${taskId}-${attemptNo}` });
      attempts.set(attempt.attemptId, attempt);
      budget.reserve(`reserve-${attempt.attemptId}`, estimateMicros);
      outbox.push({ kind: 'image.submit', attemptId: attempt.attemptId });
      return attempt;
    },
    async submit(attemptId, base) {
      const attempt = attempts.get(attemptId);
      assert.equal(attempt.state, 'queued');
      slots.occupy(attemptId, 'in_flight');
      attempts.set(attemptId, transition(attempt, 'submitting'));
      try {
        const response = await fetch(`${base}/generate`, { method: 'POST', headers: { 'Idempotency-Key': attempt.idempotencyKey, 'Content-Type': 'application/json' }, body: '{}' });
        if (response.status === 429) {
          const failure = classifyFailure({ code: 'RATE_LIMITED', acceptance: 'not_accepted', httpStatus: 429 });
          // 429 响应本身就是“未被接受”的证据，可以释放槽位与预留。
          slots.release(attemptId);
          budget.release(`reserve-${attemptId}`, { confirmedNotAccepted: true });
          attempts.set(attemptId, transition(attempts.get(attemptId), failure.action === 'retry_submission' ? 'failed' : 'unknown'));
          return { state: attempts.get(attemptId).state, action: failure.action };
        }
        const payload = await response.json();
        attempts.set(attemptId, transition(attempts.get(attemptId), 'submitted'));
        slots.transition(attemptId, 'running');
        return { state: 'submitted', jobId: payload.job_id };
      } catch {
        // 响应丢失：上游可能已接受，本地无法证明未接受，只能进入 unknown 并保留预算与槽位。
        const failure = classifyFailure({ code: 'CONNECTION_RESET', acceptance: 'unknown' });
        assert.equal(failure.action, 'reconcile');
        attempts.set(attemptId, transition(attempts.get(attemptId), 'unknown'));
        slots.transition(attemptId, 'unknown');
        return { state: 'unknown', action: failure.action };
      }
    },
    // 重放 outbox 只能处理仍可安全提交的尝试，unknown 一律跳过。
    replayOutbox() {
      const pending = outbox.filter((event) => attempts.get(event.attemptId)?.state === 'queued');
      return { submitted: pending.length, skipped: outbox.length - pending.length };
    },
  };
}

test('上游接受但响应丢失：只产生一次生成，重放不重发', async (t) => {
  const provider = await startFakeProvider('accepted_then_disconnect');
  t.after(provider.close);
  const harness = createHarness({ budgetLimit: 1_000_000 });
  harness.plan({ taskId: 'task-a', estimateMicros: 40_000 });

  const result = await harness.submit('task-a#1', provider.base);
  assert.equal(result.state, 'unknown');
  assert.equal(provider.state.acceptedSubmissions, 1);

  const replay = harness.replayOutbox();
  assert.deepEqual(replay, { submitted: 0, skipped: 1 });
  assert.equal(provider.state.acceptedSubmissions, 1);
  // unknown 仍占用预算与并发，不能被自动释放。
  assert.equal(harness.budget.reservedMicros, 40_000);
  assert.equal(harness.slots.kindOf('task-a#1'), 'unknown');
  assert.equal(holdsChargeRisk('unknown'), true);
});

test('unknown 槽位占满并发后阻止新提交，对账后才释放', async (t) => {
  const provider = await startFakeProvider('accepted_then_disconnect');
  t.after(provider.close);
  const harness = createHarness({ budgetLimit: 1_000_000, maxConcurrency: 1 });
  harness.plan({ taskId: 'task-b', estimateMicros: 10_000 });
  await harness.submit('task-b#1', provider.base);
  assert.throws(() => harness.slots.occupy('other', 'in_flight'), /SLOT_LIMIT/);
  harness.slots.release('task-b#1', { reconciled: true });
  assert.equal(harness.slots.available, 1);
});

test('预算不足时在发出 HTTP 请求前阻断', async (t) => {
  const provider = await startFakeProvider('ok');
  t.after(provider.close);
  const harness = createHarness({ budgetLimit: 30_000 });
  assert.throws(() => harness.plan({ taskId: 'task-c', estimateMicros: 40_000 }), /BUDGET_EXCEEDED/);
  assert.equal(provider.state.submissions.length, 0);
  assert.equal(harness.budget.reservedMicros, 0);
});

test('限流明确未接受时才允许重试提交，否则只进 unknown', async (t) => {
  const limited = await startFakeProvider('rate_limited');
  t.after(limited.close);
  const harness = createHarness({ budgetLimit: 1_000_000 });
  harness.plan({ taskId: 'task-d', estimateMicros: 10_000 });
  const result = await harness.submit('task-d#1', limited.base);
  assert.equal(result.action, 'retry_submission');
  assert.equal(result.state, 'failed');
  assert.equal(limited.state.acceptedSubmissions, 0);
  // 429 响应证明未被接受，槽位与预算预留都可以安全释放。
  assert.equal(harness.slots.available, 2);
  assert.equal(harness.budget.reservedMicros, 0);
  assert.equal(harness.budget.availableMicros, 1_000_000);
});

test('下载重试不触发再次生成', async (t) => {
  const provider = await startFakeProvider('download_fails_once');
  t.after(provider.close);
  const harness = createHarness({ budgetLimit: 1_000_000 });
  harness.plan({ taskId: 'task-e', estimateMicros: 10_000 });
  const submitted = await harness.submit('task-e#1', provider.base);
  assert.equal(submitted.state, 'submitted');
  const first = await fetch(`${provider.base}/files/${submitted.jobId}`);
  assert.equal(first.status, 500);
  const failure = classifyFailure({ code: 'DOWNLOAD_FAILED' });
  assert.equal(failure.action, 'retry_download');
  const second = await fetch(`${provider.base}/files/${submitted.jobId}`);
  assert.equal(second.status, 200);
  assert.equal(provider.state.acceptedSubmissions, 1);
  assert.equal(provider.state.downloads, 2);
});
