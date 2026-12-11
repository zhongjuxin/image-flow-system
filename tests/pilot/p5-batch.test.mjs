import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { loadP5Batch, runP5Batch } from '../../lib/pilot/p5-batch.mjs';

function cli(args) { return spawnSync(process.execPath, ['scripts/pilot-p5-batch.mjs', ...args], { encoding: 'utf8', env: { ...process.env, IMAGE_API_KEY: '', VISION_API_KEY: '' } }); }

test('P5 remaining batch is frozen to 19 operations across three categories with exact quota coverage', async () => {
  const batch = await loadP5Batch({ root: process.cwd() });
  assert.equal(batch.entries.length, 10); assert.equal(batch.expected.generations, 19);
  const operations = batch.entries.flatMap((entry) => entry.variants.map((variant) => variant.operationId));
  assert.equal(operations.length, 19); assert.equal(new Set(operations).size, 19);
  const counts = {}; for (const entry of batch.entries) counts[entry.category] = (counts[entry.category] ?? 0) + entry.variants.length;
  assert.deepEqual(counts, { 螺栓松动: 7, 螺栓缺失: 6, 部件形变: 6 });
  assert.equal(batch.grants.reduce((sum, grant) => sum + grant.operationIds.length, 0), 19);
  assert.deepEqual(batch.grants.map((grant) => grant.additionalRequests).sort((a, b) => b - a), [10, 9]);
  for (const grant of batch.grants) assert.equal(grant.previousLimit, 10);
});

test('P5 batch status is readable without keys or material drive and keeps all 19 pending', () => {
  const status = cli(['--status']); assert.equal(status.status, 0, status.stderr); const body = JSON.parse(status.stdout);
  assert.equal(body.p5_batch_permitted, true); assert.equal(body.batch_permitted, false); assert.equal(body.entries.length, 10);
  assert.equal(body.aggregate.pending + body.aggregate.generated + body.aggregate.unknown, 19);
  assert.ok(body.aggregate.reviewed <= body.aggregate.generated);
  const preflight = cli(['--preflight']); assert.ok([0, 2].includes(preflight.status));
  if (preflight.status === 0) { const value = JSON.parse(preflight.stdout); assert.equal(value.no_external_calls, true); assert.equal(value.projected_calls.generations, 19); assert.equal(value.batch_permitted, false); }
  else assert.equal(JSON.parse(preflight.stderr).error, 'P5_MATERIAL_UNAVAILABLE');
});

function stubService({ failGenerate = false } = {}) {
  const calls = { create: 0, select: 0, generate: 0, review: 0 };
  return {
    calls,
    async createSingle() { calls.create++; },
    async approveSingle() { return {}; },
    async selectVariant() { calls.select++; return {}; },
    async executeSingle(runId, { stage }) {
      if (stage === 'plan') return { status: 'planned', variants: [{ instruction: 'a' }, { instruction: 'b' }] };
      if (stage === 'generate') { calls.generate++; return failGenerate ? { state: 'unknown', code: 'SUBMIT_OUTCOME_UNKNOWN' } : { state: 'stored', artifact_id: `artifact-${runId}`, sha256: 'a'.repeat(64) }; }
      calls.review++; return { verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION' };
    },
    async singleStatus(runId) {
      if (runId === 'plan') return { approvals: [], fingerprint: 'f'.repeat(64), stages: { plan: { state: 'completed', result: { variants: [{}, {}] } }, generate: { state: 'ready', result: null }, review: { state: 'ready', result: null } } };
      return { approvals: [], fingerprint: 'f'.repeat(64), stages: { plan: { state: 'ready', result: null }, generate: { state: 'stored', result: { artifact_id: `artifact-${runId}` } }, review: { state: 'reviewed', result: { verdict: 'pass' } } } };
    },
  };
}
const variants = [
  { index: 0, runId: 'gen-a', operationId: 'op-a', quotaGrantId: 'grant' },
  { index: 1, runId: 'gen-b', operationId: 'op-b', quotaGrantId: 'grant' },
];
const stubBatch = { collection: 'unassigned', entries: [{ key: 'fixture', category: '螺栓松动', sourceId: 'source', planRunId: 'plan', planOperationId: 'plan-op', variants }], grants: [{ id: 'grant', operationIds: ['op-a', 'op-b'] }] };

test('batch sequencer plans once, generates and reviews each variant, and stops on unknown without review', async () => {
  const ok = stubService(); const result = await runP5Batch({ batch: stubBatch, service: ok });
  assert.equal(result.state, 'completed'); assert.equal(result.results.length, 2);
  assert.deepEqual(ok.calls, { create: 1, select: 2, generate: 2, review: 2 });
  const failed = stubService({ failGenerate: true }); const stopped = await runP5Batch({ batch: stubBatch, service: failed });
  assert.equal(stopped.state, 'stopped'); assert.equal(stopped.stop.stage, 'generate'); assert.equal(failed.calls.generate, 1); assert.equal(failed.calls.review, 0);
});
