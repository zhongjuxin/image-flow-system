import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { PilotLedger } from '../../lib/pilot/ledger.mjs';
import { PilotRunner } from '../../lib/pilot/runner.mjs';
import { FakeImageProvider } from '../../lib/pilot/providers/fake.mjs';

async function crash(t, scenario) {
  const directory = resolve('runtime-data/p1-tests', randomUUID()); await mkdir(directory, { recursive: true });
  const child = fork(resolve('tests/pilot/helpers/p1-crash-worker.mjs'), [scenario, directory], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let diagnostics = ''; child.stderr.on('data', (bytes) => { diagnostics += bytes; });
  t.after(() => { if (child.exitCode === null && !child.killed) child.kill('SIGKILL'); });
  const ready = await Promise.race([once(child, 'message').then(([message]) => message), once(child, 'exit').then(([code]) => { throw new Error(`Child exited ${code}: ${diagnostics}`); }), new Promise((_, reject) => { const timeout = setTimeout(() => reject(new Error('CHILD_READY_TIMEOUT')), 10000); timeout.unref(); })]);
  const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
  await new Promise((r) => setTimeout(r, Math.max(0, ready.waitUntil - Date.now())));
  return { directory, attempt: ready.attempt };
}

test('real process kill during submit leaves unknown with unchanged key and reservation', async (t) => {
  const { directory, attempt } = await crash(t, 'submitting');
  const ledger = new PilotLedger(resolve(directory, 'ledger.sqlite')); t.after(() => ledger.close());
  const provider = new FakeImageProvider();
  await new PilotRunner({ ledger, provider, runDirectory: directory, maxRequests: 1, budgetMicros: 1 }).runAll();
  assert.equal(ledger.getAttempt(attempt.attempt_id).state, 'unknown');
  assert.equal(ledger.getAttempt(attempt.attempt_id).idempotencyKey, attempt.idempotencyKey);
  assert.equal(provider.acceptedCount, 0); assert.equal(ledger.stats().requestCount, 1); assert.equal(ledger.stats().reservedMicros, 1);
});

test('real process kill after partial staging resumes download and preserves the partial evidence', async (t) => {
  const { directory, attempt } = await crash(t, 'partial-stage');
  const ledger = new PilotLedger(resolve(directory, 'ledger.sqlite')); t.after(() => ledger.close());
  const provider = new FakeImageProvider();
  await new PilotRunner({ ledger, provider, runDirectory: directory, maxRequests: 1, budgetMicros: 1 }).runAll();
  assert.equal(provider.acceptedCount, 0); assert.equal(ledger.stats().stored, 1); assert.equal(ledger.stats().requestCount, 1);
  assert.ok((await readFile(resolve(directory, 'outputs', `${attempt.attempt_id}.png`))).length > 25);
  const quarantine = await readdir(resolve(directory, 'outputs/.quarantine')); assert.equal(quarantine.length, 1);
  assert.equal((await readFile(resolve(directory, 'outputs/.quarantine', quarantine[0]))).length, 25);
});
