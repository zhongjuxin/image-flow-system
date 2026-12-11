import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { screenInstructions, parseVerdict } from '../../lib/pilot/vision/contracts.mjs';
import { VisionCallLedger, limitVisionClient } from '../../lib/pilot/vision/session.mjs';
import { createVisionClient } from '../../lib/pilot/vision/client.mjs';
import { currentCandidates, assertCandidate } from '../../lib/pilot/vision/candidates.mjs';
import { checkReadiness } from '../../lib/readiness.mjs';

test('industrial protections reject positive conflicting requests but retain negative prohibitions', () => {
  assert.equal(screenInstructions({ preserve: ['non_target_structure', 'lighting'], instructions: ['把所有非目标部件全部重画并改变整体光照。'] }).ok, false);
  assert.equal(screenInstructions({ preserve: ['lighting', 'camera_view'], instructions: ['不得用全图增亮、改变视角代替目标效果。'] }).ok, true);
  assert.equal(parseVerdict({ verdict: 'fail', reason_code: 'MATCHES_INSTRUCTION' }).reason_code, 'CONTRADICTORY_VERDICT');
});

test('vision metrics persist usage and latency while preserving string client contract', async () => {
  const directory = resolve('runtime-data/p4-metrics-tests', randomUUID()); await mkdir(directory, { recursive: true });
  const path = resolve(directory, 'calls.sqlite'); const config = { baseUrl: 'https://vision.example/v1', model: 'vision-fixture', maxRequests: 2 };
  const client = createVisionClient({ ...config, apiKey: 'fixture-key', transport: { post: async () => ({ status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ choices: [{ message: { content: 'fixture reply' }, finish_reason: 'stop' }], usage: { total_tokens: 15 } })) }) } });
  let ledger = new VisionCallLedger(path);
  try { const limited = limitVisionClient({ ledger, config, kind: 'review', client }); assert.equal(await limited.complete({ messages: [{ role: 'user', content: 'fixture' }] }), 'fixture reply'); assert.equal(limited.lastMetrics.usage.total_tokens, 15); } finally { ledger.close(); }
  ledger = new VisionCallLedger(path); try { const rows = ledger.rows(); assert.equal(rows.length, 1); assert.equal(rows[0].metrics.usage.total_tokens, 15); assert.ok(rows[0].metrics.elapsed_ms >= 0); } finally { ledger.close(); }
});

test('current candidate resolver includes accepted visibility refinement and binds output hashes', async () => {
  const candidates = await currentCandidates(resolve('.')); const bolt = candidates.find((row) => row.category === '螺栓松动');
  assert.equal(candidates.length, 5); assert.equal(bolt.id, 'p4-bolt-loose-000219-visible-v1');
  assert.throws(() => assertCandidate(bolt, { result: { sample_id: bolt.id }, output: { sha256: 'f'.repeat(64) } }), /CANDIDATE_EVIDENCE_CHANGED/);
  const result = spawnSync(process.execPath, ['scripts/pilot-p4-closeout.mjs', '--status'], { encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr);
  const status = JSON.parse(result.stdout); assert.equal(status.records.find((row) => row.category === '螺栓松动').sample_id, bolt.id); assert.equal(status.metrics.evaluable, 5); assert.equal(status.metrics.humanNegative, 0); assert.equal(status.batch_permitted, false);
});

test('readiness displays limited sample authorization without authorizing batch or training', () => {
  const report = checkReadiness({}, { generation: { approved: true, source_upload_authorized: true, model: 'image', budgetMode: 'request_count', maxRequests: 10 } });
  assert.equal(report.limited_samples.generation_authorized, true); assert.equal(report.api_call_permitted, false); assert.equal(report.batch_permitted, false); assert.equal(report.training_eligible, false); assert.equal(report.ready_for_adapter_implementation, false);
});
