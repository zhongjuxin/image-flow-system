import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { makePng } from '../../scripts/build-fixtures.mjs';
import { PilotLedger } from '../../lib/pilot/ledger.mjs';
import { FakeImageProvider } from '../../lib/pilot/providers/fake.mjs';
import { PilotRunner } from '../../lib/pilot/runner.mjs';
import { buildPilotTasks } from '../../lib/pilot/tasks.mjs';
import { buildPilotReport, writeContactSheet } from '../../lib/pilot/report.mjs';

const root = resolve(process.cwd());
function task(count = 20) {
  return buildPilotTasks({ count, sourceRoot: resolve(root, 'examples/images'), scenarioId: 'background-change-v1' });
}
async function setup(t, providerOptions = {}) {
  const dir = resolve(root, 'runtime-data', 'pilot-tests', randomUUID());
  await mkdir(dir, { recursive: true });
  const ledger = new PilotLedger(resolve(dir, 'ledger.sqlite'));
  const provider = new FakeImageProvider(providerOptions);
  const runner = new PilotRunner({ ledger, provider, runDirectory: dir, concurrency: 4, maxRequests: 1000 });
  t.after(async () => { ledger.close(); });
  return { dir, ledger, provider, runner };
}

test('300 pilot tasks are generated with unique attempts and source lineage', async (t) => {
  const { ledger, runner } = await setup(t);
  const tasks = await task(300);
  assert.equal(tasks.length, 300);
  assert.equal(new Set(tasks.map((row) => row.task_id)).size, 300);
  const registered = ledger.register(tasks);
  assert.equal(registered, 300);
  const result = await runner.runAll();
  assert.equal(result.submitted, 300);
  assert.equal(result.stored, 300);
  assert.equal(result.failed, 0);
  const stats = ledger.stats();
  assert.equal(stats.tasks, 300);
  assert.equal(stats.attempts, 300);
  assert.equal(stats.artifacts, 300);
  assert.equal(stats.providerAccepted, 300);
  assert.equal(stats.trainingEligible, false);
});

test('concurrency and request budget stop before extra provider calls', async (t) => {
  const { ledger, runner, provider } = await setup(t);
  ledger.register(await task(20));
  runner.maxRequests = 7;
  const result = await runner.runAll();
  assert.equal(result.submitted, 7);
  assert.equal(result.skipped, 13);
  assert.equal(provider.acceptedCount, 7);
  assert.equal(ledger.stats().reservedRequests, 7);
});

test('accepted then disconnect is unknown and never blindly resubmitted', async (t) => {
  const { ledger, runner, provider } = await setup(t, { scenario: 'accepted_then_disconnect' });
  ledger.register(await task(3));
  const first = await runner.runAll();
  assert.equal(first.unknown, 3);
  assert.equal(provider.acceptedCount, 3);
  const replay = await runner.resume();
  assert.equal(replay.submitted, 0);
  assert.equal(provider.acceptedCount, 3);
  assert.equal(ledger.stats().unknown, 3);
});

test('download failure retries download without resubmitting generation', async (t) => {
  const { ledger, runner, provider } = await setup(t, { scenario: 'download_fails_once' });
  ledger.register(await task(5));
  const result = await runner.runAll();
  assert.equal(result.stored, 5);
  assert.equal(provider.acceptedCount, 5);
  assert.equal(provider.downloadCount, 10);
});

test('report and contact sheet contain non-training simulation markers', async (t) => {
  const { dir, ledger, runner } = await setup(t);
  ledger.register(await task(3));
  await runner.runAll();
  const report = buildPilotReport(ledger.stats());
  assert.equal(report.mode, 'simulation_only');
  assert.equal(report.training_eligible, false);
  const sheet = await writeContactSheet({ ledger, directory: dir });
  assert.match(await readFile(sheet, 'utf8'), /simulation_only/);
  assert.match(await readFile(sheet, 'utf8'), /training_eligible/);
});

test('contact sheet includes all pages and escapes untrusted instructions', async (t) => {
  const { dir, ledger } = await setup(t);
  const tasks = await task(501);
  tasks[0].instruction = '<img src=x onerror=alert(1)>';
  ledger.register(tasks);
  const sheet = await writeContactSheet({ ledger, directory: dir });
  const html = await readFile(sheet, 'utf8');
  assert.equal((html.match(/<article>/g) ?? []).length, 501);
  assert.equal(html.includes('<img src=x'), false);
  assert.ok(html.includes('&lt;img'));
});

test('real provider mode is blocked without explicit key', async (t) => {
  const { runner } = await setup(t);
  assert.throws(() => runner.assertProductionReady({ apiKey: '', baseUrl: 'https://api.example.com/v1', model: 'gpt-image-2' }), /API_KEY_REQUIRED/);
});
