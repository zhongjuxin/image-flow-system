import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { makePng } from '../../scripts/build-fixtures.mjs';
import { LoopbackImagesProvider } from '../../lib/pilot/providers/images-protocol.mjs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PilotLedger } from '../../lib/pilot/ledger.mjs';
import { PilotRunner } from '../../lib/pilot/runner.mjs';
import { FakeImageProvider } from '../../lib/pilot/providers/fake.mjs';
import { buildPilotTasks } from '../../lib/pilot/tasks.mjs';
const controlModule = await import('../../lib/pilot/provider-control.mjs').catch(() => ({}));
async function setup(t, count = 2) {
  const directory = resolve('runtime-data/p3-tests', randomUUID()); await mkdir(directory, { recursive: true });
  const ledger = new PilotLedger(resolve(directory, 'ledger.sqlite')); t.after(() => ledger.close()); const tasks = await buildPilotTasks({ count }); ledger.register(tasks);
  return { directory, ledger, tasks };
}
const policy = { accountId: 'local-contract', capacity: 1, refillPerMs: 0.001, queryLimit: 2, queryDeadlineMs: 60000 };

test('runner uses loopback multipart protocol through storage, review and export without another submit', async (t) => {
  const { directory, ledger } = await setup(t, 1); let submitted = 0;
  const server = createServer(async (req, res) => { for await (const _chunk of req) {} submitted++; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ b64_json: makePng().toString('base64') }] })); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => { server.closeAllConnections(); server.close(); });
  const runner = new PilotRunner({ ledger, provider: new LoopbackImagesProvider({ baseUrl: `http://127.0.0.1:${server.address().port}/v1` }), runDirectory: directory });
  await runner.runAll(); await runner.resume(); assert.equal(submitted, 1); assert.equal(ledger.stats().stored, 1); assert.equal(ledger.stats().unknown, 0);
  const row = ledger.pageArtifacts().items[0]; ledger.review({ artifactId: row.artifact_id, revision: row.revision, decision: 'approve', actor: 'owner', reason: 'local protocol fixture', operationId: randomUUID() });
  const { exportPilot, verifyExportForUse } = await import('../../lib/pilot/export.mjs'); const pkg = await exportPilot({ directory, ledger }); assert.equal((await verifyExportForUse({ directory, ledger, exportId: pkg.export_id })).count, 1);
});

test('shared token bucket and Retry-After survive reconnect across different run IDs', async (t) => {
  assert.equal(typeof controlModule.ProviderControl, 'function', 'Missing persistent provider account control');
  const { directory } = await setup(t); const path = resolve(directory, 'provider-control.sqlite');
  const first = new controlModule.ProviderControl(path, policy); const second = new controlModule.ProviderControl(path, policy); t.after(() => { first.close(); second.close(); });
  assert.equal(first.takeSubmission({ now: 1000 }).ok, true); assert.equal(second.takeSubmission({ now: 1000 }).waitMs, 1000);
  first.cooldown({ retryAfterMs: 5000, now: 1000 }); assert.equal(second.takeSubmission({ now: 2000 }).waitMs, 4000);
  assert.equal(second.takeSubmission({ now: 6000 }).ok, true);
  assert.throws(() => new controlModule.ProviderControl(path, { ...policy, capacity: 2 }), /PROVIDER_CONFIG_CHANGED/);
});

test('query attempt limit and deadline persist and enforce 5/10/20/30-second intervals', async (t) => {
  assert.equal(typeof controlModule.ProviderControl, 'function', 'Missing persistent query deadline');
  const { directory } = await setup(t); const path = resolve(directory, 'control.sqlite'); const control = new controlModule.ProviderControl(path, policy); t.after(() => control.close());
  assert.equal(control.takeQuery('attempt-key', { now: 1000 }).ok, true);
  assert.deepEqual(control.takeQuery('attempt-key', { now: 2000 }), { ok: false, reason: 'QUERY_WAIT', waitMs: 4000 });
  assert.equal(control.takeQuery('attempt-key', { now: 6000 }).ok, true);
  assert.equal(control.takeQuery('attempt-key', { now: 16000 }).reason, 'QUERY_LIMIT');
  control.beginQuery('another', { now: 1000 }); assert.equal(control.takeQuery('another', { now: 61000 }).reason, 'QUERY_DEADLINE');
  const extended = new controlModule.ProviderControl(path, { ...policy, accountId: 'other-account', queryLimit: 6, queryDeadlineMs: 120000 }); t.after(() => extended.close());
  for (const now of [1000, 6000, 16000, 36000, 66000]) assert.equal(extended.takeQuery('progress', { now }).ok, true);
  assert.equal(extended.takeQuery('progress', { now: 66001 }).waitMs, 29999);
});

test('runner uses the account gate before reserving, and unknown 429 sets shared cooldown without freeing risk', async (t) => {
  assert.equal(typeof controlModule.ProviderControl, 'function', 'Missing runner-integrated provider control');
  const { directory, ledger } = await setup(t); const control = new controlModule.ProviderControl(resolve(directory, 'control.sqlite'), policy); t.after(() => control.close());
  const provider = new FakeImageProvider(); provider.submit = async () => { throw Object.assign(new Error('RATE_LIMITED'), { acceptance: 'unknown', retryAfterMs: 5000 }); };
  await new PilotRunner({ ledger, provider, runDirectory: directory, providerControl: control, concurrency: 1 }).runAll();
  assert.equal(ledger.stats().requestCount, 1); assert.equal(ledger.stats().unknown, 1); assert.equal(ledger.stats().reservedMicros, 1);
  const gate = control.takeSubmission(); assert.equal(gate.ok, false); assert.ok(gate.waitMs > 0);
});

test('runner does not poll beyond persistent limit, leaves unknown and never resubmits', async (t) => {
  assert.equal(typeof controlModule.ProviderControl, 'function', 'Missing persistent polling guard');
  const { directory, ledger } = await setup(t, 1); const control = new controlModule.ProviderControl(resolve(directory, 'control.sqlite'), { ...policy, queryLimit: 1 }); t.after(() => control.close());
  const provider = new FakeImageProvider(); provider.fetchJob = async (job) => ({ ...job, status: 'running' });
  const runner = new PilotRunner({ ledger, provider, providerControl: control, runDirectory: directory }); await runner.runAll(); await runner.resume();
  assert.equal(ledger.stats().unknown, 1); assert.equal(ledger.stats().requestCount, 1); assert.equal(provider.acceptedCount, 1);
});

test('query accounting for the same task in different run databases never collides', async (t) => {
  const first = await setup(t, 1); const second = await setup(t, 1);
  const control = new controlModule.ProviderControl(resolve(first.directory, 'control.sqlite'), { ...policy, capacity: 5, queryLimit: 1 }); t.after(() => control.close());
  for (const run of [first, second]) {
    const provider = new FakeImageProvider(); await new PilotRunner({ ledger: run.ledger, provider, runDirectory: run.directory, providerControl: control }).runAll();
    assert.equal(run.ledger.stats().stored, 1); assert.equal(run.ledger.stats().unknown, 0);
  }
});

test('a poll before next_at waits without turning a known job into unknown', async (t) => {
  const { directory, ledger } = await setup(t, 1); const control = new controlModule.ProviderControl(resolve(directory, 'control.sqlite'), policy); t.after(() => control.close());
  const provider = new FakeImageProvider(); provider.fetchJob = async (job) => ({ ...job, status: 'running' });
  const runner = new PilotRunner({ ledger, provider, providerControl: control, runDirectory: directory }); await runner.runAll(); await runner.resume();
  assert.equal(ledger.pageAttempts().items[0].state, 'submitted'); assert.equal(ledger.stats().unknown, 0);
});

test('cost evidence cannot release an unknown submission and billing survives runner restart', async (t) => {
  const { directory, ledger } = await setup(t, 1); const billing = { currency: 'USD', priceMicros: 100, priceSource: 'fixture-price', settlement: 'evidence_required' };
  const provider = new FakeImageProvider({ scenario: 'accepted_then_disconnect' });
  await new PilotRunner({ ledger, provider, runDirectory: directory, maxRequests: 2, budgetMicros: 200, unitReserveMicros: 100, billing }).runAll();
  const a = ledger.pageAttempts().items[0];
  assert.throws(() => ledger.recordCost({ attemptId: a.attempt_id, actualMicros: 1, currency: 'USD', evidenceRef: 'not acceptance evidence', operationId: randomUUID() }), /ACCEPTANCE_UNRESOLVED/);
  ledger.reconcile({ attemptId: a.attempt_id, conclusion: 'accepted', actor: 'owner', reason: 'fixture', evidenceRef: 'bound job', operationId: randomUUID(), expectedState: 'unknown', providerJob: { providerJobId: `fake-${a.attempt_id}`, attemptId: a.attempt_id, status: 'completed', idempotencyKey: a.idempotencyKey } });
  await new PilotRunner({ ledger, provider: new FakeImageProvider(), runDirectory: directory, maxRequests: 2, budgetMicros: 200, unitReserveMicros: 100 }).runAll();
  assert.equal(ledger.stats().reservedMicros, 100); assert.equal(ledger.stats().settledMicros, 0);
});

test('billing cannot be introduced after submission or configured below its price reservation', async (t) => {
  const { directory, ledger } = await setup(t, 1); const billing = { currency: 'USD', priceMicros: 100, priceSource: 'fixture-price', settlement: 'evidence_required' };
  const runner = new PilotRunner({ ledger, provider: new FakeImageProvider(), runDirectory: directory, maxRequests: 2, budgetMicros: 200, unitReserveMicros: 10, billing });
  await assert.rejects(runner.runAll(), /PRICE_EXCEEDS_RESERVATION/); assert.equal(ledger.stats().requestCount, 0);
  await new PilotRunner({ ledger, provider: new FakeImageProvider(), runDirectory: directory, maxRequests: 2, budgetMicros: 200, unitReserveMicros: 10 }).runAll();
  assert.throws(() => ledger.configureBilling(billing), /BILLING_REQUIRES_NEW_RUN/);
});

test('manual cost settlement is blocked during execution and before accepted terminal state', async (t) => {
  const { ledger, tasks } = await setup(t, 1); ledger.configure({ maxRequests: 1, budgetMicros: 100, unitReserveMicros: 100 }); ledger.configureBilling({ currency: 'USD', priceMicros: 100, priceSource: 'fixture-price' });
  const a = ledger.createAttempt(tasks[0]); ledger.reserveSubmission(a.attempt_id); ledger.updateAttempt(a.attempt_id, { state: 'submitted', accepted: true });
  const input = { attemptId: a.attempt_id, actualMicros: 70, currency: 'USD', evidenceRef: 'fixture', operationId: randomUUID() };
  assert.throws(() => ledger.recordCost(input), /COST_NOT_FINAL/);
  ledger.updateAttempt(a.attempt_id, { state: 'failed' }); const lease = ledger.acquireRun('executor');
  assert.throws(() => ledger.recordCost(input), /RUN_BUSY/); ledger.releaseRun(lease);
  assert.equal(ledger.recordCost(input).actual_micros, 70);
});

test('actual usage settlement is idempotent, currency fixed and missing cost stays reserved even after storage', async (t) => {
  const { directory, ledger } = await setup(t, 1);
  assert.equal(typeof ledger.recordCost, 'function', 'Missing explicit cost evidence ledger');
  const provider = new FakeImageProvider(); const runner = new PilotRunner({ ledger, provider, runDirectory: directory, maxRequests: 2, budgetMicros: 200, unitReserveMicros: 100, billing: { currency: 'USD', priceMicros: 100, priceSource: 'fixture-price', settlement: 'evidence_required' } });
  await runner.runAll(); const attempt = ledger.pageAttempts().items[0]; assert.equal(ledger.stats().stored, 1); assert.equal(ledger.stats().reservedMicros, 100); assert.equal(ledger.stats().settledMicros, 0);
  const input = { attemptId: attempt.attempt_id, actualMicros: 70, currency: 'USD', evidenceRef: 'fixture-usage-001', operationId: randomUUID() };
  assert.throws(() => ledger.recordCost({ ...input, currency: 'CNY' }), /CURRENCY_CONFLICT/);
  assert.throws(() => ledger.recordCost({ ...input, actualMicros: 101 }), /SETTLE_EXCEEDS_RESERVATION/);
  assert.deepEqual(ledger.recordCost(input), ledger.recordCost(input)); assert.equal(ledger.stats().reservedMicros, 0); assert.equal(ledger.stats().settledMicros, 70);
});
