import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PilotLedger } from '../../lib/pilot/ledger.mjs';
import { PilotRunner } from '../../lib/pilot/runner.mjs';
import { FakeImageProvider } from '../../lib/pilot/providers/fake.mjs';
import { buildPilotTasks } from '../../lib/pilot/tasks.mjs';

async function setup(t, scenario = 'ok') {
  const directory = resolve('runtime-data/p2-tests', randomUUID()); await mkdir(directory, { recursive: true });
  const path = resolve(directory, 'ledger.sqlite'); const ledger = new PilotLedger(path); t.after(() => ledger.close());
  const tasks = await buildPilotTasks({ count: 1 }); ledger.register(tasks);
  const provider = new FakeImageProvider({ scenario });
  const runner = new PilotRunner({ ledger, provider, runDirectory: directory, maxRequests: 3, budgetMicros: 300, unitReserveMicros: 100 });
  return { directory, path, ledger, tasks, provider, runner };
}
const evidence = (attempt, conclusion) => ({ attemptId: attempt.attempt_id, conclusion, actor: 'local-owner', reason: 'Local fixture reconciliation', evidenceRef: 'audit-record-001', operationId: randomUUID(), expectedState: 'unknown' });

test('unknown remains reserved without evidence, known rejection releases exactly once and never retries automatically', async (t) => {
  const { ledger, runner } = await setup(t, 'accepted_then_disconnect'); await runner.runAll();
  const a = ledger.pageTasks().items[0]; const attempt = ledger.getAttempt(a.attempt_id);
  assert.equal(typeof ledger.reconcile, 'function', 'Missing evidence-based reconciliation');
  assert.throws(() => ledger.reconcile({ ...evidence(attempt, 'not_accepted'), evidenceRef: '' }), /EVIDENCE_REQUIRED/);
  assert.throws(() => ledger.reconcile({ ...evidence(attempt, 'accepted'), providerJob: { providerJobId: 'real-id', status: 'completed' } }), /INVALID_FAKE_JOB/);
  const uncertain = ledger.reconcile(evidence(attempt, 'unknown')); assert.equal(uncertain.state, 'unknown'); assert.equal(ledger.stats().reservedMicros, 100);
  const request = evidence(attempt, 'not_accepted'); const result = ledger.reconcile(request);
  assert.equal(result.state, 'failed'); assert.equal(ledger.stats().reservedMicros, 0); assert.equal(ledger.stats().requestCount, 1);
  assert.deepEqual(ledger.reconcile(request), result);
  assert.throws(() => ledger.reconcile({ ...request, conclusion: 'accepted' }), /OPERATION_CONFLICT/);
  await runner.resume(); assert.equal(ledger.stats().requestCount, 1);
  assert.equal(ledger.pageReconciliations().items.length, 2);
});

test('accepted unknown is restored by a bound fake job and download, without another generation', async (t) => {
  const { ledger, runner, provider } = await setup(t, 'accepted_then_disconnect'); await runner.runAll();
  assert.equal(typeof ledger.reconcile, 'function', 'Missing evidence-based reconciliation');
  const a = ledger.getAttempt(ledger.pageTasks().items[0].attempt_id);
  ledger.reconcile({ ...evidence(a, 'accepted'), providerJob: { providerJobId: `fake-${a.attempt_id}`, attemptId: a.attempt_id, status: 'completed', idempotencyKey: a.idempotencyKey } });
  await runner.resume(); assert.equal(provider.acceptedCount, 1); assert.equal(ledger.stats().stored, 1); assert.equal(ledger.stats().settledMicros, 100);
});

test('redo is an idempotent new attempt with a distinct key and instruction snapshot; original lineage survives', async (t) => {
  const { ledger, tasks, runner, provider, directory } = await setup(t); await runner.runAll();
  const old = ledger.pageArtifacts().items[0];
  ledger.review({ artifactId: old.artifact_id, revision: old.revision, decision: 'redo', actor: 'local-owner', reason: 'Change instruction', operationId: randomUUID() });
  assert.equal(typeof ledger.redo, 'function', 'Missing multi-attempt redo');
  const request = { taskId: tasks[0].task_id, instruction: 'Change background to white; preserve subject.', actor: 'local-owner', reason: 'Explicit local retry', operationId: randomUUID() };
  const next = ledger.redo(request); assert.equal(next.attempt_no, 2); assert.notEqual(next.attempt_id, old.attempt_id);
  assert.deepEqual(ledger.redo(request), next);
  assert.throws(() => ledger.redo({ ...request, operationId: randomUUID() }), /LIVE_ATTEMPT_EXISTS/);
  const original = ledger.getAttempt(old.attempt_id); assert.notEqual(next.idempotencyKey, original.idempotencyKey);
  assert.equal(ledger.stats().requestCount, 1); // 创建重做不等于批准后执行
  await runner.resume();
  assert.equal(provider.acceptedCount, 2); assert.equal(ledger.stats().requestCount, 2); assert.equal(ledger.stats().artifacts, 2);
  assert.equal(ledger.getAttempt(next.attempt_id).instruction, request.instruction);
  assert.equal(ledger.task(tasks[0].task_id).instruction, tasks[0].instruction);
  assert.equal(ledger.artifact(old.artifact_id).status, 'redo_requested');
  assert.equal(ledger.artifact(old.artifact_id).superseded, true); assert.equal(ledger.artifact(old.artifact_id).attempt_no, 1);
  const newArtifact = ledger.artifact(`artifact-${next.attempt_id}`); assert.equal(newArtifact.instruction, request.instruction);
  assert.notEqual(newArtifact.path, old.path);
  assert.equal(ledger.pageTasks().items.length, 1); assert.equal(ledger.pageAttempts({ taskId: tasks[0].task_id }).items.length, 2);
});

test('revoke can be re-reviewed with current revision; a superseded candidate cannot be approved', async (t) => {
  const { ledger, runner, tasks } = await setup(t); await runner.runAll(); const row = ledger.pageArtifacts().items[0];
  const first = ledger.review({ artifactId: row.artifact_id, revision: 1, decision: 'approve', actor: 'local-owner', reason: 'fixture only', operationId: randomUUID() });
  const revoked = ledger.review({ artifactId: row.artifact_id, revision: first.revision, decision: 'revoke', actor: 'local-owner', reason: 'retracted', operationId: randomUUID() });
  const accepted = ledger.review({ artifactId: row.artifact_id, revision: revoked.revision, decision: 'approve', actor: 'local-owner', reason: 'reviewed again', operationId: randomUUID() });
  assert.equal(accepted.revision, 4);
  ledger.review({ artifactId: row.artifact_id, revision: 4, decision: 'redo', actor: 'local-owner', reason: 'new attempt required', operationId: randomUUID() });
  assert.equal(typeof ledger.redo, 'function', 'Missing multi-attempt redo');
  ledger.redo({ taskId: tasks[0].task_id, instruction: 'A new attempt', actor: 'local-owner', reason: 'retry', operationId: randomUUID() });
  assert.throws(() => ledger.review({ artifactId: row.artifact_id, revision: 5, decision: 'approve', actor: 'local-owner', reason: 'old result', operationId: randomUUID() }), /SUPERSEDED_ARTIFACT/);
});

test('retry identity cannot collide with another task suffix', async (t) => {
  const { ledger, tasks, runner } = await setup(t); const other = { ...tasks[0], task_id: `${tasks[0].task_id}-2` }; ledger.register([other]); await runner.runAll();
  const old = ledger.artifact(`artifact-attempt-${tasks[0].task_id}`); ledger.review({ artifactId: old.artifact_id, revision: 1, decision: 'redo', actor: 'owner', reason: 'retry', operationId: randomUUID() });
  const next = ledger.redo({ taskId: tasks[0].task_id, instruction: 'New instruction', actor: 'owner', reason: 'retry', operationId: randomUUID() });
  assert.notEqual(next.attempt_id, `attempt-${other.task_id}`); await runner.resume(); assert.equal(ledger.stats().stored, 3);
});

test('redo instruction uses the same 4000-character bound as the original task', async (t) => {
  const { ledger, runner, tasks } = await setup(t, 'rate_limited'); await runner.runAll();
  assert.throws(() => ledger.redo({ taskId: tasks[0].task_id, instruction: 'a'.repeat(4001), actor: 'owner', reason: 'retry', operationId: randomUUID() }), /INVALID_INSTRUCTION/);
  assert.equal(ledger.pageAttempts().items.length, 1);
});

test('unknown forbids redo, invalidates no reservations, and active lease blocks manual lifecycle mutation', async (t) => {
  const { ledger, tasks, runner } = await setup(t, 'accepted_then_disconnect'); await runner.runAll();
  assert.equal(typeof ledger.redo, 'function', 'Missing multi-attempt redo');
  const request = { taskId: tasks[0].task_id, instruction: 'retry', actor: 'local-owner', reason: 'retry', operationId: randomUUID() };
  assert.throws(() => ledger.redo(request), /LIVE_ATTEMPT_EXISTS/);
  const lease = ledger.acquireRun('executor');
  assert.throws(() => ledger.reconcile(evidence(ledger.getAttempt(ledger.pageTasks().items[0].attempt_id), 'not_accepted')), /RUN_BUSY/);
  ledger.releaseRun(lease); assert.equal(ledger.stats().reservedMicros, 100);
});
