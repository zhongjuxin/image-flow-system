import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
function cli(args) { return spawnSync(process.execPath, ['scripts/pilot-p5-step1.mjs', ...args], { encoding: 'utf8', env: { ...process.env, IMAGE_API_KEY: '', VISION_API_KEY: '' } }); }

test('P5 step one is frozen to one source, one generation and one operation-scoped extension', async () => {
  const config = JSON.parse(await readFile('config/pilot-p5-step1.json', 'utf8'));
  assert.equal(config.approved, true); assert.equal(config.batch_permitted, false); assert.equal(config.training_eligible, false); assert.equal(config.auto_approve_permitted, false);
  assert.equal(config.collection, 'unassigned'); assert.equal(config.category, '螺栓缺失');
  assert.equal(config.quotaApproval.approved, true); assert.equal(config.quotaApproval.additionalRequests, 1); assert.equal(config.quotaApproval.previousLimit, 10);
  assert.deepEqual(config.quotaApproval.operationIds, [config.operationIds.generate]);
  assert.equal(config.expected.generation_requests, 1); assert.equal(config.expected.review_requests, 1); assert.equal(config.expected.plan_requests_max, 2);
  const policy = JSON.parse(await readFile('config/pilot-single.json', 'utf8'));
  const index = JSON.parse(await readFile(policy.snapshot, 'utf8'));
  const source = index.sources.find((row) => row.id === config.sourceId);
  assert.ok(source); assert.equal(source.category, config.category); assert.match(source.sha256, /^[a-f0-9]{64}$/);
  const used = new Set();
  for (const directory of ['runtime-data/p4-samples/oil-leak-000207-variant02-v1','runtime-data/p4-samples/p4-bolt-loose-000219-visible-v1','runtime-data/p4-calibration/data-one-p4-closeout-v1/p4-bolt-missing-000213-v1/sample','runtime-data/p4-calibration/data-one-p4-closeout-v1/p4-crack-000313-v1/sample','runtime-data/p4-calibration/data-one-p4-closeout-v1/p4-deformation-000205-v1/sample-attempt-2']) used.add(sha(await readFile(resolve(directory, 'source.png'))));
  assert.equal(used.has(source.sha256), false, 'P5 source must not be one of the P4 calibration sources');
});

test('P5 status is readable without keys or the material drive and never grants batch', () => {
  const status = cli(['--status']); assert.equal(status.status, 0, status.stderr); const body = JSON.parse(status.stdout);
  assert.ok(body.plan === null || body.plan.stages.plan.state === 'completed');
  assert.ok(body.generation === null || body.generation.stages.generate.state === 'stored');
  assert.equal(body.human_review_required, body.generation?.stages?.review?.state === 'reviewed');
  assert.equal(body.batch_permitted, false); assert.equal(body.training_eligible, false);
  const preflight = cli(['--preflight']); assert.ok(preflight.status === 0 || preflight.status === 2);
  if (preflight.status === 0) { const value = JSON.parse(preflight.stdout); assert.equal(value.no_external_calls, true); assert.equal(value.batch_permitted, false); assert.equal(value.training_eligible, false); }
  else assert.equal(JSON.parse(preflight.stderr).error, 'P5_MATERIAL_UNAVAILABLE');
});
