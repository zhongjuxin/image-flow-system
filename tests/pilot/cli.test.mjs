import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { PilotService } from '../../lib/pilot/service.mjs';

const cli = resolve('scripts/pilot-run.mjs');
function execute(args) { return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 60000 }); }

test('CLI creates a new run and resumes without extra submissions', () => {
  const id = `cli-${randomUUID()}`;
  const args = ['--provider', 'fake', '--count', '20', '--run-id', id, '--concurrency', '4'];
  const first = execute(args); assert.equal(first.status, 0, first.stderr);
  const a = JSON.parse(first.stdout); assert.equal(a.result.stored, 20); assert.equal(a.api_call_permitted, false);
  const next = execute(args); assert.equal(next.status, 0, next.stderr);
  const b = JSON.parse(next.stdout); assert.equal(b.result.submitted, 0); assert.equal(b.stats.requestCount, 20);
});

test('folder plan can be executed with fake provider without uploading the sources', () => {
  const plan = spawnSync(process.execPath, [resolve('scripts/pilot-plan.mjs')], { encoding: 'utf8', timeout: 60000 });
  assert.equal(plan.status, 0, plan.stderr); const result = JSON.parse(plan.stdout);
  const run = execute(['--provider', 'fake', '--plan', result.plan_file, '--run-id', `plan-cli-${randomUUID()}`]);
  assert.equal(run.status, 0, run.stderr); const report = JSON.parse(run.stdout);
  assert.equal(report.stats.tasks, 9); assert.equal(report.result.stored, 9); assert.equal(report.api_call_permitted, false);
});

test('CLI runs are visible and safely resumable from the workbench service', async () => {
  const id = `shared-cli-${randomUUID()}`;
  const cli = execute(['--provider', 'fake', '--count', '3', '--run-id', id]);
  assert.equal(cli.status, 0, cli.stderr);
  const service = new PilotService();
  await service.start(id);
  await Promise.all([...service.active.values()].map((entry) => entry.promise));
  const state = await service.status(id);
  assert.equal(state.last_error, null); assert.equal(state.stats.stored, 3); assert.equal(state.stats.requestCount, 3);
});

test('CLI rejects real providers, path escape and unknown flags before running', () => {
  for (const args of [['--provider', 'openai-images'], ['--run-id', '../escape'], ['--unexpected', '1'], ['--provider', 'fake', '--count']]) {
    const result = execute(args); assert.equal(result.status, 1); assert.equal(JSON.parse(result.stderr).api_call_permitted, false);
  }
});
