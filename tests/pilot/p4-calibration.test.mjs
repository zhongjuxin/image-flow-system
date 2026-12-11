import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { makePng } from '../../scripts/build-fixtures.mjs';
const api = await import('../../lib/pilot/vision/calibration.mjs').catch(() => ({}));
const hash = (b) => createHash('sha256').update(b).digest('hex');
async function fixture(category) { const home = resolve('runtime-data/p4-calibration-tests', randomUUID()); await mkdir(home, { recursive: true }); return { home, sourceBytes: makePng(), policy: { id: `calibration-${category}`, category, sourceSha256: hash(makePng()), generationModel: 'image-fixture', reviewModel: 'vision-fixture', providerId: 'fixture-site', rule: { approved: true, id: category, version: 'v1', required_preserves: ['camera_view'] } } }; }

test('each fixed category plans once, generates once and reviews actual instruction; replays cost nothing', async () => {
  assert.equal(typeof api.runCalibrationCase, 'function');
  for (const category of ['bolt-loose', 'bolt-missing', 'crack', 'component-deformation']) {
    const args = await fixture(category); let plans = 0; let generations = 0; let reviews = 0;
    const input = { ...args, client: { complete: async () => { plans++; return JSON.stringify({ subject: { kind: '设备', attributes: ['可见金属部位'] }, preserves: ['camera_view'], variants: [{ instruction: `仅在目标位置添加 ${category} 外观变化，其余保留。`, changes: [category], preserves: ['camera_view'] }] }); } }, generate: async ({ instruction }) => { generations++; assert.match(instruction, new RegExp(category)); return { ok: true, state: 'stored', model: 'image-fixture', outputBytes: makePng(1), output_sha256: hash(makePng(1)) }; }, review: async ({ instruction, sourceBytes, resultBytes }) => { reviews++; assert.match(instruction, new RegExp(category)); assert.deepEqual(sourceBytes, makePng()); assert.deepEqual(resultBytes, makePng(1)); return { verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION' }; } };
    assert.equal((await api.runCalibrationCase(input)).state, 'reviewed'); assert.equal((await api.runCalibrationCase(input)).state, 'reviewed');
    assert.equal(plans, 1); assert.equal(generations, 1); assert.equal(reviews, 1);
  }
});

test('bad planning and unknown generation stop calibration rather than changing source or retrying', async () => {
  const args = await fixture('crack'); let generated = 0;
  const input = { ...args, client: { complete: async () => 'invalid' }, generate: async () => { generated++; }, review: async () => {} };
  const result = await api.runCalibrationCase(input); assert.equal(result.state, 'needs_human'); await api.runCalibrationCase(input); assert.equal(generated, 0);
});

test('review-only negative control remains explicitly synthetic and never creates a generation', async () => {
  assert.equal(typeof api.runNegativeControl, 'function'); const args = await fixture('oil-leak'); let reviewed = 0;
  const input = { home: args.home, policy: args.policy, sourceBytes: args.sourceBytes, instruction: '仅在目标接缝添加油迹', review: async ({ sourceBytes, resultBytes }) => { reviewed++; assert.deepEqual(sourceBytes, resultBytes); return { verdict: 'fail', reason_code: 'INSTRUCTION_NOT_EXECUTED' }; } };
  const result = await api.runNegativeControl(input); assert.equal(result.expected, 'fail'); assert.equal(result.actual, 'fail'); assert.equal(result.provenance, 'synthetic'); assert.equal(result.generation_requests, 0);
  await api.runNegativeControl(input); assert.equal(reviewed, 1);
});
