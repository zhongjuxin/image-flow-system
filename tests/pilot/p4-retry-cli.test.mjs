import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';

test('retry approval is separated from immutable calibration policy and covers exactly one new submission', async () => {
  const approval = JSON.parse(await readFile('config/pilot-p4-retries.json', 'utf8'));
  const original = JSON.parse(await readFile('config/pilot-p4-calibration.json', 'utf8'));
  assert.equal(approval.calibrationId, original.id); assert.equal(approval.approvals.length, 1);
  const retry = approval.approvals[0]; assert.equal(retry.previousSampleId, original.cases[0].id); assert.notEqual(retry.retryId, retry.previousSampleId);
  assert.equal(retry.maxGenerationRequests, 1); assert.equal(retry.attemptNo, 2); assert.equal(retry.duplicate_charge_risk_accepted, true);
  assert.equal(original.maxGenerationRequests, 4); assert.equal(approval.batch_permitted, false);
});

test('status selects the accepted refinement and preserves its predecessor identity', () => {
  const result = spawnSync(process.execPath, ['scripts/pilot-p4-closeout.mjs', '--status'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); const body = JSON.parse(result.stdout);
  const current = body.records.find((row) => row.category === '螺栓松动'); assert.equal(current.sample_id, 'p4-bolt-loose-000219-visible-v1'); assert.equal(current.supersedes, 'p4-bolt-loose-000219-dns-recovery3'); assert.equal(current.human, 'approve'); assert.equal(body.batch_permitted, false);
});
