import test from 'node:test';
import assert from 'node:assert/strict';
import { makePng } from '../../scripts/build-fixtures.mjs';
import { buildPlanningMessages } from '../../lib/pilot/vision/planner.mjs';
import { reviewPair, buildReviewMessages } from '../../lib/pilot/vision/reviewer.mjs';
import { parseVerdict } from '../../lib/pilot/vision/contracts.mjs';
import { runP4Sample } from '../../lib/pilot/vision/sample.mjs';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
const rule = { id: 'bolt-loose', version: 'bolt-visibility-v1', required_preserves: ['non_target_structure'], visibility: { required: true, standard: '整图正常查看时可辨，不依赖极端放大；不夸张断开、不删除目标。' } };
async function review(reply) { return reviewPair({ client: { complete: async () => JSON.stringify(reply) }, model: 'vision-fixture', promptVersion: 'industrial-v3', sourceBytes: makePng(), resultBytes: makePng(1), instruction: '目标螺栓适度退出并形成可辨间隙，保留其余部位。', rule }); }

test('visibility rules enter both planning and review and explicitly request a separate observation', () => {
  const planned = buildPlanningMessages({ scenario: 'bolt-loose', promptVersion: 'industrial-v3', sourceBytes: makePng(), rule });
  assert.match(planned[0].content, /整图正常查看时可辨/);
  const paired = buildReviewMessages({ instruction: '修改目标', promptVersion: 'industrial-v3', sourceBytes: makePng(), resultBytes: makePng(1), rule });
  assert.match(paired[0].content, /defect_visibility/); assert.match(paired[0].content, /DEFECT_TOO_SUBTLE/); assert.match(paired[0].content, /visible|subtle|not_visible/);
});

test('business visibility is not inferred from pass or notes and missing visibility cannot pass', async () => {
  const result = await review({ verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION', notes: '已执行' });
  assert.equal(result.verdict, 'uncertain'); assert.equal(result.reason_code, 'VISIBILITY_NOT_ASSESSED'); assert.equal(result.needs_human, true);
});

test('subtle is a fail recommendation, unreadable is uncertain, visible alone is not automatic approval', async () => {
  for (const [visibility, verdict, reason] of [['subtle','fail','DEFECT_TOO_SUBTLE'],['not_visible','uncertain','NOT_VISIBLE'],['visible','pass','MATCHES_INSTRUCTION']]) {
    const result = await review({ verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION', defect_visibility: visibility, notes: '仅视觉估计，不作精确测量' });
    assert.equal(result.verdict, verdict); assert.equal(result.reason_code, reason); assert.equal(result.defect_visibility, visibility); assert.equal(result.approved, false); assert.equal(result.auto_approve_permitted, false);
  }
  const bad = await review({ verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION', defect_visibility: 'obviously' }); assert.equal(bad.verdict, 'uncertain');
});

test('visible defect does not override structural failure and unknown extra fields remain invalid', async () => {
  const result = await review({ verdict: 'fail', reason_code: 'SUBJECT_CHANGED', defect_visibility: 'visible', notes: '其它部件变了' }); assert.equal(result.verdict, 'fail'); assert.equal(result.reason_code, 'SUBJECT_CHANGED');
  const extra = parseVerdict({ verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION', defect_visibility: 'visible', approved: true }); assert.equal(extra.reason_code, 'SCHEMA_INVALID');
});

test('sample persistence keeps visibility evidence without converting an AI suggestion into approval', async () => {
  const home = resolve('runtime-data/p4-visibility-tests', randomUUID()); await mkdir(home, { recursive: true }); const image = makePng(); const output = makePng(1);
  const result = await runP4Sample({ home, sourceBytes: image, scope: { id: 'visible-bolt-one', approved: true, sourceSha256: createHash('sha256').update(image).digest('hex'), instruction: '螺栓松动可辨', generationModel: 'image-fixture', reviewModel: 'vision-fixture', maxGenerationRequests: 1, maxReviewRequests: 1, rule }, generate: async () => ({ ok: true, state: 'stored', outputBytes: output, output_sha256: createHash('sha256').update(output).digest('hex'), model: 'image-fixture' }), review: async () => ({ verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION', defect_visibility: 'subtle', approved: false }) });
  assert.equal(result.review.defect_visibility, 'subtle'); assert.equal(result.review.verdict, 'fail'); assert.equal(result.review.reason_code, 'DEFECT_TOO_SUBTLE'); assert.equal(result.approved, false);
});
