import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { currentHumanDecision } from '../../lib/pilot/vision/closeout.mjs';
function cli(args) { return spawnSync(process.execPath, ['scripts/pilot-p4-closeout.mjs', ...args], { encoding: 'utf8', env: { ...process.env, IMAGE_API_KEY: '', VISION_API_KEY: '' } }); }

test('closeout status works without a key and reflects only bound human decisions', async () => {
  const result = cli(['--status']); assert.equal(result.status, 0, result.stderr); const body = JSON.parse(result.stdout);
  assert.equal(body.complete, true); assert.equal(body.acceptance, 'engineering_and_human_review'); assert.equal(body.statistical_quality_verified, false); assert.equal(body.batch_permitted, false);
  for (const row of body.records) {
    const decision = await currentHumanDecision(dirname(row.output));
    assert.equal(row.human, decision?.decision ?? null);
    assert.equal(row.provenance, decision ? 'human' : 'unlabeled');
    if (decision) assert.equal(row.output_sha256, decision.output_sha256);
  }
});

test('paid calibration needs explicit confirmation and rejects arbitrary count or source overrides', () => {
  assert.equal(JSON.parse(cli([]).stderr).error, 'CALIBRATION_CONFIRMATION_REQUIRED');
  assert.equal(JSON.parse(cli(['--confirm-real-calls']).stderr).error, 'API_KEY_REQUIRED');
  for (const args of [['--batch'], ['--count', '100'], ['--source', 'anything'], ['--status', '--confirm-real-calls']]) assert.equal(JSON.parse(cli(args).stderr).error, 'INVALID_ARGUMENT');
});

test('calibration policy is fixed to four categories with bounded generation and vision limits', async () => {
  const config = JSON.parse(await readFile('config/pilot-p4-calibration.json', 'utf8'));
  assert.equal(config.cases.length, 4); assert.equal(config.maxGenerationRequests, 4); assert.equal(config.maxVisionRequests, 13); assert.equal(config.batch_permitted, false);
  assert.deepEqual(config.cases.map((row) => row.category), ['螺栓松动', '螺栓缺失', '裂纹', '部件形变']); assert.equal(config.negativeControl.provenance, 'synthetic');
});
