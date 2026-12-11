import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const configFile = 'config/pilot-p4-sample.json';
function cli(args) { return spawnSync(process.execPath, ['scripts/pilot-p4-sample.mjs', ...args], { encoding: 'utf8', env: { ...process.env, IMAGE_API_KEY: '', VISION_API_KEY: '' } }); }

test('approved P4 sample freezes actual variant two rather than a caller supplied instruction', async () => {
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  const evidenceBytes = await readFile(config.planFile); const plan = JSON.parse(evidenceBytes);
  assert.equal(config.approved, true); assert.equal(config.batch_permitted, false);
  assert.equal(config.instruction, plan.result.variants[1].instruction); assert.equal(config.sourceSha256, plan.source_sha256);
  assert.equal(config.planSha256, createHash('sha256').update(evidenceBytes).digest('hex')); assert.equal(config.maxGenerationRequests, 1); assert.equal(config.maxReviewRequests, 1);
  assert.equal(config.generationModel, 'gpt-image-2.5-sunburst'); assert.equal(config.reviewModel, 'gpt-6.1-sol');
});

test('sample command refuses generation without confirmation or keys and rejects batch overrides', () => {
  const noConfirm = cli([]); assert.equal(noConfirm.status, 2); assert.equal(JSON.parse(noConfirm.stderr).error, 'P4_SAMPLE_CONFIRMATION_REQUIRED');
  const noKey = cli(['--confirm-real-call']); assert.equal(noKey.status, 2); assert.equal(JSON.parse(noKey.stderr).error, 'API_KEY_REQUIRED');
  for (const args of [['--count','10'],['--batch'],['--source','other'],['--confirm-real-call','--confirm-real-call']]) {
    const result = cli(args); assert.equal(result.status, 2); assert.equal(JSON.parse(result.stderr).error, 'INVALID_ARGUMENT');
  }
});
