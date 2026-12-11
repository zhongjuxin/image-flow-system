import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { planSource } from '../../lib/pilot/vision/planner.mjs';
import { makePng } from '../../scripts/build-fixtures.mjs';

const sourceBytes = makePng(); const sourceSha256 = createHash('sha256').update(sourceBytes).digest('hex');
const rule = { id: 'oil-leak', approved: true, required_preserves: ['camera_view'] };
const variant = (index, instruction = `在目标位置实施第 ${index} 种程度不同的油迹编辑，其余结构保留。`) => ({ instruction, changes: [`目标油迹变化${index}`], preserves: ['camera_view'] });
function clientFor(plan) { let calls = 0; return { get calls() { return calls; }, async complete() { calls++; return JSON.stringify(plan); } }; }
const options = { model: 'vision-fixture', promptVersion: 'p6-v1', scenario: 'oil-leak', sourceSha256, sourceBytes, rule, providerId: 'https://images.example/v1', variantsRequired: 4 };
test('P6 planning requires four variants with distinct editing plans', async () => {
  const client = clientFor({ subject: { kind: '设备', attributes: [] }, preserves: ['camera_view'], variants: [0, 1, 2, 3].map((index) => variant(index)) });
  const planned = await planSource({ ...options, client, cache: null });
  assert.equal(planned.status, 'planned'); assert.equal(planned.variants.length, 4); assert.equal(client.calls, 1);
});
test('P6 planning stops instead of accepting fewer than four variants', async () => {
  const client = clientFor({ subject: { kind: '设备', attributes: [] }, preserves: ['camera_view'], variants: [0, 1, 2].map((index) => variant(index)) });
  const planned = await planSource({ ...options, client, cache: null });
  assert.equal(planned.status, 'needs_human'); assert.equal(planned.code, 'PLAN_VARIANT_COUNT'); assert.equal(client.calls, 2);
});
test('P6 planning rejects four paraphrases that describe the same edit', async () => {
  const variants = [variant(0, '在目标处添加油迹，保留其余。'), variant(1, '在目标处添加油迹 保留其余'), variant(2), variant(3)];
  variants[1].changes = variants[0].changes;
  const client = clientFor({ subject: { kind: '设备', attributes: [] }, preserves: ['camera_view'], variants });
  const planned = await planSource({ ...options, client, cache: null });
  assert.equal(planned.status, 'needs_human'); assert.match(planned.code, /PLAN_VARIANTS_NOT_DISTINCT|DUPLICATE_INSTRUCTION/);
});
