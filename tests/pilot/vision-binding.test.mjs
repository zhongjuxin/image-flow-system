import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { makePng } from '../../scripts/build-fixtures.mjs';
import { planSource } from '../../lib/pilot/vision/planner.mjs';
import { reviewPair } from '../../lib/pilot/vision/reviewer.mjs';
import { VisionCache } from '../../lib/pilot/vision/cache.mjs';
import { summarizeShadow, evaluateShadowGate } from '../../lib/pilot/vision/shadow.mjs';
const sha = (b) => createHash('sha256').update(b).digest('hex');
const rule = { id: 'oil-leak', version: 'draft-1', category: '漏油', approved: false, allowed_changes: ['目标接缝局部油迹'], required_preserves: ['non_target_structure', 'camera_view'], avoid: ['整张重绘'], unsuitable: ['看不清接缝'] };
const plan = { subject: { kind: '设备', attributes: ['接缝'] }, preserves: rule.required_preserves, variants: [{ instruction: '在目标接缝添加少量油迹，保留其余结构和视角。', changes: ['目标接缝局部油迹'], preserves: rule.required_preserves }] };

async function cache(t) { const home = resolve('runtime-data/vision-binding-tests', randomUUID()); await mkdir(home, { recursive: true }); const value = new VisionCache(resolve(home, 'cache.sqlite')); t.after(() => value.close()); return value; }

test('planner sends validated image bytes and business rules to client, not a placeholder', async (t) => {
  let request; const image = makePng();
  const result = await planSource({ client: { complete: async (args) => { request = args; return JSON.stringify(plan); } }, cache: await cache(t), model: 'vision-model', promptVersion: 'v2', scenario: 'oil-leak', sourceSha256: sha(image), sourceBytes: image, rule });
  assert.equal(result.status, 'planned');
  const content = request.messages.find((r) => r.role === 'user').content; const part = content.find((r) => r.type === 'image_url');
  assert.equal(part.image_url.url, `data:image/png;base64,${image.toString('base64')}`); assert.match(request.messages[0].content, /目标接缝局部油迹/); assert.equal(result.batch_permitted, false);
});

test('planner rejects wrong source hashes without touching cache or client', async (t) => {
  let calls = 0;
  await assert.rejects(planSource({ client: { complete: async () => { calls++; return JSON.stringify(plan); } }, cache: await cache(t), model: 'vision-model', promptVersion: 'v2', scenario: 'oil-leak', sourceSha256: '0'.repeat(64), sourceBytes: makePng(), rule }), /SOURCE_HASH_MISMATCH/); assert.equal(calls, 0);
});

test('cache is bound to rule content and provider and does not reuse old placeholder plans', async (t) => {
  let calls = 0; const image = makePng(); const store = await cache(t);
  const input = { client: { complete: async () => { calls++; return JSON.stringify(plan); } }, cache: store, model: 'vision-model', promptVersion: 'v2', scenario: 'oil-leak', sourceSha256: sha(image), sourceBytes: image, rule, providerId: 'site-a' };
  await planSource(input); await planSource(input); assert.equal(calls, 1);
  await planSource({ ...input, rule: { ...rule, avoid: ['整张重绘', '新增管路'] } }); assert.equal(calls, 2);
  await planSource({ ...input, providerId: 'site-b' }); assert.equal(calls, 3);
});

test('review pairs two PNG payloads and enforces missing instruction as inconclusive without a call', async () => {
  let request; let calls = 0; const client = { complete: async (args) => { request = args; calls++; return JSON.stringify({ verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION', notes: 'ok' }); } };
  const missing = await reviewPair({ client, model: 'vision-model', promptVersion: 'v2', sourceBytes: makePng(), instruction: null, resultBytes: makePng(1), rule });
  assert.equal(missing.needs_human, true); assert.equal(missing.reason_code, 'INSTRUCTION_MISSING'); assert.equal(calls, 0);
  const result = await reviewPair({ client, model: 'vision-model', promptVersion: 'v2', sourceBytes: makePng(), instruction: '添加局部油迹', resultBytes: makePng(1), rule });
  const images = request.messages.find((r) => r.role === 'user').content.filter((r) => r.type === 'image_url'); assert.equal(images.length, 2); assert.notEqual(images[0].image_url.url, images[1].image_url.url);
  assert.equal(result.approved, false); assert.equal(result.mode, 'shadow_only'); assert.match(request.messages[0].content, /伪影/);
});

test('pass with a defect or uncertainty reason is escalated instead of hiding contradictions', async () => {
  const result = await reviewPair({ client: { complete: async () => JSON.stringify({ verdict: 'pass', reason_code: 'SUBJECT_CHANGED' }) }, model: 'vision-model', promptVersion: 'v2', sourceBytes: makePng(), instruction: '修改背景', resultBytes: makePng(1), rule });
  assert.equal(result.verdict, 'uncertain'); assert.equal(result.needs_human, true);
});

test('shadow gate cannot pass positive-only, missing-label or unknown-instruction cohorts', () => {
  const positive = summarizeShadow(Array.from({ length: 300 }, () => ({ ai: 'pass', human: 'approve', ms: 1 })));
  assert.equal(positive.falseAcceptRate, null); assert.equal(positive.falseAcceptRateEvaluable, false); assert.equal(evaluateShadowGate({ summary: positive }).decision, 'insufficient');
  const incomplete = summarizeShadow([{ ai: 'pass', human: 'approve', instructionKnown: false }, { ai: 'fail', human: null }]); assert.equal(incomplete.evaluable, 0);
  const mixed = summarizeShadow([{ ai: 'pass', human: 'reject' }, { ai: 'fail', human: 'reject' }, { ai: 'uncertain', human: 'approve' }, { ai: 'fail', human: 'approve' }]);
  assert.equal(mixed.falseAcceptRate, 0.5); assert.equal(mixed.falseRejectRate, 0.5); assert.equal(mixed.uncertainRatio, 0.25);
});
