import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { PilotLedger } from '../../lib/pilot/ledger.mjs';
import { PilotRunner } from '../../lib/pilot/runner.mjs';
import { FakeImageProvider } from '../../lib/pilot/providers/fake.mjs';
import { buildPilotTasks } from '../../lib/pilot/tasks.mjs';

async function setup(t, count = 3) {
  const directory = resolve('runtime-data/p1-tests', randomUUID()); await mkdir(directory, { recursive: true });
  const path = resolve(directory, 'ledger.sqlite'); const ledger = new PilotLedger(path); t.after(() => ledger.close());
  const tasks = await buildPilotTasks({ count }); ledger.register(tasks);
  return { directory, path, ledger, tasks };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('F02: CLI resumes an expired owner without clearing unknown or resetting budget', async (t) => {
  const id = `p1-stale-${randomUUID()}`; const directory = resolve('runtime-data/pilot', id); await mkdir(directory, { recursive: true });
  const ledger = new PilotLedger(resolve(directory, 'ledger.sqlite'));
  const tasks = await buildPilotTasks({ count: 2 }); ledger.register(tasks);
  ledger.configure({ maxRequests: 2, budgetMicros: 2, unitReserveMicros: 1 });
  const lease = ledger.acquireRun('dead-process', { leaseMs: 100 });
  const attempt = ledger.createAttempt(tasks[0], lease); ledger.reserveSubmission(attempt.attempt_id, lease);
  ledger.close(); await sleep(150);
  const cli = spawnSync(process.execPath, [resolve('scripts/pilot-run.mjs'), '--provider', 'fake', '--count', '2', '--run-id', id], { encoding: 'utf8', timeout: 20000 });
  assert.equal(cli.status, 0, cli.stderr);
  const report = JSON.parse(cli.stdout); assert.equal(report.stats.unknown, 1); assert.equal(report.stats.stored, 1); assert.equal(report.stats.requestCount, 2);
});

test('F04: different databases have different keys and a reopened attempt keeps its key', async (t) => {
  const first = await setup(t, 1); const second = await setup(t, 1);
  const a = first.ledger.createAttempt(first.tasks[0]); const b = second.ledger.createAttempt(second.tasks[0]);
  assert.notEqual(a.idempotencyKey, b.idempotencyKey); assert.notEqual(a.run_id, b.run_id);
  const reopened = new PilotLedger(first.path); t.after(() => reopened.close());
  assert.equal(reopened.getAttempt(a.attempt_id).idempotencyKey, a.idempotencyKey);
  const shared = new FakeImageProvider();
  await new PilotRunner({ ...first, runDirectory: first.directory, provider: shared }).runAll();
  await new PilotRunner({ ...second, runDirectory: second.directory, provider: shared }).runAll();
  assert.equal(shared.acceptedCount, 2);
});

test('F09: source identity binds hash, group, split and path atomically', async (t) => {
  const { ledger, tasks } = await setup(t, 1); const original = tasks[0];
  const variants = [
    { ...original, source_sha256: 'f'.repeat(64), source_group_id: 'another-group' },
    { ...original, source_path: 'examples/images/another.png' },
    { ...original, source_group_id: 'another-group' },
  ];
  for (const [i, variant] of variants.entries()) {
    const fresh = { ...original, task_id: `valid-first-${i}` };
    assert.throws(() => ledger.register([fresh, { ...variant, task_id: `conflict-${i}` }]), /SOURCE_CONFLICT/);
    assert.equal(ledger.stats().tasks, 1);
  }
});

test('P1 fencing: old owner cannot create, change, reserve, publish, or release the new lease', async (t) => {
  const { ledger, path, tasks } = await setup(t, 2);
  const old = ledger.acquireRun('old', { leaseMs: 100 });
  const attempt = ledger.createAttempt(tasks[0], old); ledger.reserveSubmission(attempt.attempt_id, old);
  await sleep(150); const second = new PilotLedger(path); t.after(() => second.close());
  const next = second.acquireRun('next');
  assert.ok(next.fence > old.fence); assert.equal(second.getAttempt(attempt.attempt_id).state, 'unknown');
  assert.throws(() => ledger.createAttempt(tasks[1], old), /LEASE_LOST/);
  assert.throws(() => ledger.updateAttempt(attempt.attempt_id, { state: 'submitted' }, old), /LEASE_LOST/);
  assert.throws(() => ledger.notAccepted(attempt.attempt_id, 'late', old), /LEASE_LOST/);
  assert.throws(() => ledger.addArtifact(attempt.attempt_id, {}, old), /LEASE_LOST/);
  assert.throws(() => ledger.reserveSubmission(attempt.attempt_id, old), /LEASE_LOST/);
  assert.throws(() => ledger.releaseRun(old), /LEASE_LOST/);
  assert.throws(() => second.createAttempt(tasks[1]), /LEASE_REQUIRED/);
  second.releaseRun(next);
});

test('two real processes racing for one lease have exactly one winner', async (t) => {
  const { path } = await setup(t, 1);
  const children = [1, 2].map(() => fork(resolve('tests/pilot/helpers/p1-lease-worker.mjs'), [path], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }));
  t.after(() => children.forEach((child) => { if (child.exitCode === null && !child.killed) child.kill('SIGKILL'); }));
  await Promise.all(children.map((child) => once(child, 'message')));
  const results = children.map((child) => once(child, 'message').then(([result]) => result));
  const exits = children.map((child) => once(child, 'exit'));
  children.forEach((child) => child.send('go'));
  const verdicts = await Promise.all(results); await Promise.all(exits);
  assert.equal(verdicts.filter((r) => r.acquired).length, 1);
  assert.equal(verdicts.find((r) => !r.acquired).error, 'RUN_BUSY');
});

test('F05: one worker failure stops intake and drains siblings before releasing the lease', async (t) => {
  const { ledger, directory } = await setup(t, 6);
  const provider = new FakeImageProvider(); const submit = provider.submit.bind(provider); let inflight = 0;
  provider.submit = async (options) => { inflight++; try { await sleep(options.task.task_id.endsWith('1') ? 5 : 150); return await submit(options); } finally { inflight--; } };
  const update = ledger.updateAttempt.bind(ledger);
  ledger.updateAttempt = (id, patch, lease) => { if (id.endsWith('1') && patch.state === 'submitted') throw new Error('INJECTED_DATABASE_FAILURE'); return update(id, patch, lease); };
  await assert.rejects(new PilotRunner({ ledger, provider, runDirectory: directory, concurrency: 2 }).runAll(), /INJECTED_DATABASE_FAILURE|RUN_FAILED/);
  assert.equal(inflight, 0); assert.equal(provider.acceptedCount, 2); assert.equal(ledger.stats().running, false);
  const snapshot = ledger.stats(); await sleep(100); assert.deepEqual(ledger.stats(), snapshot);
});

test('F03: a terminated staging write is isolated and resumed without another submission', async (t) => {
  const { ledger, directory } = await setup(t, 1);
  const provider = new FakeImageProvider();
  const runner = new PilotRunner({ ledger, provider, runDirectory: directory });
  // File publication has its own interruption tests; here an unfinished staging file must not block a run.
  await mkdir(resolve(directory, 'outputs/.staging'), { recursive: true });
  await writeFile(resolve(directory, 'outputs/.staging/interrupted.part'), 'partial', { flag: 'wx' });
  await runner.runAll();
  assert.equal(ledger.stats().stored, 1); assert.equal(provider.acceptedCount, 1);
  assert.equal(await readFile(resolve(directory, 'outputs/.staging/interrupted.part'), 'utf8'), 'partial');
});
