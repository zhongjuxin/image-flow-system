import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PilotLedger } from '../../lib/pilot/ledger.mjs';
import { PilotRunner } from '../../lib/pilot/runner.mjs';
import { FakeImageProvider } from '../../lib/pilot/providers/fake.mjs';
import { buildPilotTasks } from '../../lib/pilot/tasks.mjs';

async function create(t, options = {}) {
  const directory = resolve('runtime-data/pilot-tests', randomUUID());
  await mkdir(directory, { recursive: true });
  const path = resolve(directory, 'ledger.sqlite');
  const ledger = new PilotLedger(path);
  t.after(() => ledger.close());
  const tasks = await buildPilotTasks({ count: options.count ?? 6 });
  ledger.register(tasks);
  return { path, directory, ledger, tasks };
}

test('budget and request reservation are atomic across two ledger connections', async (t) => {
  const { path, ledger, tasks } = await create(t);
  const second = new PilotLedger(path); t.after(() => second.close());
  ledger.configure({ maxRequests: 1, budgetMicros: 100, unitReserveMicros: 60 });
  const a = ledger.createAttempt(tasks[0]); const b = second.createAttempt(tasks[1]);
  assert.equal(ledger.reserveSubmission(a.attempt_id).state, 'submitting');
  assert.throws(() => second.reserveSubmission(b.attempt_id), /REQUEST_LIMIT|BUDGET_EXCEEDED/);
  assert.equal(second.stats().reservedMicros, 60);
  assert.equal(second.stats().requestCount, 1);
  assert.throws(() => ledger.reserveSubmission(a.attempt_id), /INVALID_STATE/);
});

test('register is idempotent, conflicting source groups and changed tasks roll back', async (t) => {
  const { ledger, tasks } = await create(t);
  assert.equal(ledger.register(tasks), 0);
  const changed = structuredClone(tasks); changed[0].instruction = 'different';
  assert.throws(() => ledger.register(changed), /TASK_CONFLICT/);
  const escaped = { ...tasks[0], task_id: '../escape' };
  assert.throws(() => ledger.register([escaped]), /INVALID_TASK_ID/);
  assert.equal(ledger.stats().tasks, tasks.length);
  const group = tasks.map((row) => ({ ...row, split: row.split === 'train' ? 'validation' : 'train', task_id: `new-${row.task_id}` }));
  assert.throws(() => ledger.register(group), /SOURCE_CONFLICT/);
});

test('runner lock prevents concurrent execution; stale submitting intent becomes unknown', async (t) => {
  const { ledger, path, tasks } = await create(t);
  ledger.configure({ maxRequests: 6, budgetMicros: 600, unitReserveMicros: 100 });
  const now = Date.now();
  const old = ledger.acquireRun('owner-a', { now, leaseMs: 60000 });
  const second = new PilotLedger(path); t.after(() => second.close());
  assert.throws(() => second.acquireRun('owner-b', { now }), /RUN_BUSY/);
  const a = ledger.createAttempt(tasks[0], old); ledger.reserveSubmission(a.attempt_id, old);
  const next = second.acquireRun('owner-b', { now: now + 60001 });
  assert.equal(second.getAttempt(a.attempt_id).state, 'unknown');
  assert.equal(second.stats().reservedMicros, 100);
  assert.throws(() => ledger.heartbeat(old), /LEASE_LOST/);
  second.releaseRun(next);
});

test('unknown consumes concurrency capacity and blocks a new submission', async (t) => {
  const { ledger, path, tasks } = await create(t, { count: 3 });
  ledger.configure({ maxRequests: 3, budgetMicros: 300, unitReserveMicros: 100 });
  const provider = new FakeImageProvider({ scenario: 'accepted_then_disconnect' });
  const runner = new PilotRunner({ ledger, provider, runDirectory: resolve(path, '..'), maxRequests: 3, concurrency: 1, budgetMicros: 300, unitReserveMicros: 100 });
  await runner.runAll();
  assert.equal(ledger.stats().unknown, 1);
  const queued = ledger.createAttempt(tasks[1]);
  assert.throws(() => ledger.reserveSubmission(queued.attempt_id, null, 1), /CONCURRENCY_LIMIT/);
});

test('paused runner does not start new submissions; resume keeps cumulative cap', async (t) => {
  const { directory, ledger } = await create(t);
  const provider = new FakeImageProvider();
  const runner = new PilotRunner({ ledger, provider, runDirectory: directory, maxRequests: 2, concurrency: 2 });
  ledger.setPaused(true);
  const paused = await runner.runAll();
  assert.equal(paused.submitted, 0);
  ledger.setPaused(false);
  await runner.runAll(); await runner.resume();
  assert.equal(ledger.stats().requestCount, 2);
  assert.equal(provider.acceptedCount, 2);
});

test('stored and uncertain tasks do not count as fresh submissions when resuming', async (t) => {
  const { directory, ledger } = await create(t);
  const provider = new FakeImageProvider();
  const runner = new PilotRunner({ ledger, provider, runDirectory: directory, maxRequests: 6 });
  await runner.runAll();
  const again = await runner.resume();
  assert.equal(again.submitted, 0);
  assert.equal(again.stored, 0);
  assert.equal(provider.acceptedCount, 6);
});

test('failed download survives provider restart and resumes without generation', async (t) => {
  const { directory, ledger } = await create(t, { count: 3 });
  const failed = new FakeImageProvider({ scenario: 'download_always_fails' });
  const a = new PilotRunner({ ledger, provider: failed, runDirectory: directory, maxRequests: 3, downloadAttempts: 2 });
  await a.runAll();
  assert.equal(ledger.stats().generated, 3);
  const fresh = new FakeImageProvider();
  const b = new PilotRunner({ ledger, provider: fresh, runDirectory: directory, maxRequests: 3 });
  await b.resume();
  assert.equal(ledger.stats().stored, 3);
  assert.equal(fresh.acceptedCount, 0);
});

test('changed source is detected before submission and is not charged', async (t) => {
  const { directory, ledger } = await create(t, { count: 1 });
  const { makePng } = await import('../../scripts/build-fixtures.mjs');
  const path = resolve(directory, 'input.png'); await writeFile(path, makePng(1));
  const original = (await buildPilotTasks({ count: 1 }))[0];
  const task = { ...original, task_id: 'changed-source', source_id: 'changed-source', source_path: path };
  ledger.register([task]);
  const provider = new FakeImageProvider();
  const runner = new PilotRunner({ ledger, provider, runDirectory: directory, maxRequests: 2 });
  await runner.runAll();
  assert.equal(provider.acceptedCount, 1);
  const attempt = ledger.createAttempt(task);
  assert.equal(attempt.error, 'SOURCE_CHANGED');
  assert.equal(attempt.request_count, 0);
});

test('file collision never overwrites another file or registers incorrect bytes', async (t) => {
  const { directory, ledger, tasks } = await create(t, { count: 1 });
  const attempt = ledger.createAttempt(tasks[0]);
  await mkdir(resolve(directory, 'outputs'), { recursive: true });
  const path = resolve(directory, 'outputs', `${attempt.attempt_id}.png`);
  await writeFile(path, 'existing content', { flag: 'wx' });
  const runner = new PilotRunner({ ledger, provider: new FakeImageProvider(), runDirectory: directory });
  await runner.runAll();
  assert.equal(await readFile(path, 'utf8'), 'existing content');
  assert.equal(ledger.stats().artifacts, 0);
  assert.equal(ledger.getAttempt(attempt.attempt_id).state, 'generated');
});

test('stored artifact replay must match the original bytes and cannot claim different metadata', async (t) => {
  const { directory, ledger } = await create(t, { count: 1 });
  await new PilotRunner({ ledger, provider: new FakeImageProvider(), runDirectory: directory }).runAll();
  const row = ledger.pageArtifacts().items[0];
  assert.equal(ledger.addArtifact(row.attempt_id, row).sha256, row.sha256);
  assert.throws(() => ledger.addArtifact(row.attempt_id, { ...row, sha256: 'f'.repeat(64) }), /ARTIFACT_CONFLICT/);
});

test('paginated records use bounded queries, reviews have revision checks and append history', async (t) => {
  const { directory, ledger } = await create(t, { count: 8 });
  await new PilotRunner({ ledger, provider: new FakeImageProvider(), runDirectory: directory }).runAll();
  const first = ledger.pageArtifacts({ limit: 3 });
  const second = ledger.pageArtifacts({ limit: 3, cursor: first.nextCursor });
  assert.equal(first.items.length, 3); assert.equal(second.items.length, 3);
  assert.equal(new Set([...first.items, ...second.items].map((r) => r.artifact_id)).size, 6);
  const row = first.items[0];
  const decision = { artifactId: row.artifact_id, revision: row.revision, decision: 'approve', actor: 'local-user', reason: 'fixture path checked', operationId: randomUUID() };
  const review = ledger.review(decision);
  assert.deepEqual(ledger.review(decision), review);
  assert.throws(() => ledger.review({ ...decision, operationId: randomUUID() }), /REVISION_CONFLICT/);
  assert.equal(ledger.stats().approved, 1);
  assert.equal(ledger.pageArtifacts({ limit: 5, status: 'approved' }).items.length, 1);
  assert.throws(() => ledger.review({ ...decision, revision: review.revision, decision: 'approve', reason: '', operationId: randomUUID() }), /REASON_REQUIRED/);
});
