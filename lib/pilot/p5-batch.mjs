import { readFile, lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inspectPng } from '../files.mjs';
import { imageLimits } from './tasks.mjs';
import { readIndexedImage } from './vision/dataset.mjs';
import { currentCandidates } from './vision/candidates.mjs';
import { readSampleEvidence } from './vision/closeout.mjs';
import { singleQuota } from './single.mjs';

const fail = (code) => { throw new Error(code); };
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const OP_ID = /^[A-Za-z0-9_-]{1,100}$/;

export async function loadP5Batch({ root }) {
  const config = JSON.parse(await readFile(resolve(root, 'config/pilot-p5-batch.json'), 'utf8'));
  const generation = JSON.parse(await readFile(resolve(root, 'config/pilot-provider.json'), 'utf8'));
  if (config.schema_version !== '1.0' || config.approved !== true || config.p5_batch_permitted !== true || config.batch_permitted !== false || config.training_eligible !== false || config.auto_approve_permitted !== false || config.collection !== 'unassigned') fail('P5_BATCH_NOT_APPROVED');
  if (!Array.isArray(config.entries) || config.entries.length !== 10 || !Array.isArray(config.grants) || config.grants.length !== 2) fail('P5_BATCH_SHAPE_INVALID');
  const runIds = new Set(); const operationIds = new Set(); const planIds = new Set(); const groups = new Set(); const categoryCounts = {};
  const operations = [];
  for (const entry of config.entries) {
    if (!RUN_ID.test(entry.planRunId ?? '') || !OP_ID.test(entry.planOperationId ?? '') || planIds.has(entry.planRunId) || operationIds.has(entry.planOperationId)) fail('P5_BATCH_ID_CONFLICT');
    planIds.add(entry.planRunId); operationIds.add(entry.planOperationId);
    if (!Array.isArray(entry.variants) || entry.variants.length < 1 || entry.variants.length > 2) fail('P5_BATCH_VARIANTS_INVALID');
    categoryCounts[entry.category] = (categoryCounts[entry.category] ?? 0) + entry.variants.length;
    for (const variant of entry.variants) {
      if (!Number.isSafeInteger(variant.index) || variant.index < 0 || variant.index > 1 || !RUN_ID.test(variant.runId ?? '') || !OP_ID.test(variant.operationId ?? '') || !OP_ID.test(variant.quotaGrantId ?? '')) fail('P5_BATCH_VARIANT_INVALID');
      if (runIds.has(variant.runId) || operationIds.has(variant.operationId)) fail('P5_BATCH_ID_CONFLICT');
      runIds.add(variant.runId); operationIds.add(variant.operationId); operations.push({ entry: entry.key, ...variant });
    }
    if (groups.has(entry.sourceId)) fail('P5_BATCH_SOURCE_DUPLICATE');
    groups.add(entry.sourceId);
  }
  if (operations.length !== config.expected.generations || operations.length !== 19) fail('P5_BATCH_COUNT_INVALID');
  const expectedCategories = { 螺栓松动: 7, 螺栓缺失: 6, 部件形变: 6 };
  for (const [category, count] of Object.entries(expectedCategories)) if (categoryCounts[category] !== count) fail('P5_BATCH_CATEGORY_INVALID');
  if (Object.keys(categoryCounts).some((category) => !Object.hasOwn(expectedCategories, category))) fail('P5_BATCH_CATEGORY_INVALID');
  const covered = new Map();
  for (const grant of config.grants) {
    if (grant.approved !== true || !OP_ID.test(grant.id ?? '') || grant.previousLimit !== generation.maxRequests || !Number.isSafeInteger(grant.additionalRequests) || grant.additionalRequests < 1 || grant.additionalRequests > 10 || !Array.isArray(grant.operationIds) || grant.operationIds.length !== grant.additionalRequests || typeof grant.evidenceRef !== 'string' || !grant.evidenceRef.trim()) fail('P5_BATCH_GRANT_INVALID');
    for (const operationId of grant.operationIds) { if (covered.has(operationId)) fail('P5_BATCH_GRANT_OVERLAP'); covered.set(operationId, grant.id); }
  }
  for (const operation of operations) if (covered.get(operation.operationId) !== operation.quotaGrantId) fail('P5_BATCH_GRANT_MISMATCH');
  if (covered.size !== operations.length) fail('P5_BATCH_GRANT_UNUSED');
  return config;
}

async function calibrationHashes(root) {
  const hashes = new Set();
  for (const candidate of await currentCandidates(root)) hashes.add((await readSampleEvidence(candidate.directory)).source.sha256);
  return hashes;
}

async function groupCollection(root, groupId) {
  const path = resolve(root, 'runtime-data/single-groups/groups.sqlite');
  try { await lstat(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare('SELECT collection FROM groups WHERE id=?').get(groupId)?.collection ?? null; } finally { db.close(); }
}

export async function preflightP5Batch({ root, batch, probeHome }) {
  const policy = JSON.parse(await readFile(resolve(root, 'config/pilot-single.json'), 'utf8'));
  const generation = JSON.parse(await readFile(resolve(root, 'config/pilot-provider.json'), 'utf8'));
  const index = JSON.parse(await readFile(resolve(root, policy.snapshot), 'utf8'));
  let calibration; try { calibration = await calibrationHashes(root); } catch { fail('P5_CALIBRATION_EVIDENCE_CHANGED'); }
  const seen = new Set(); const entries = [];
  for (const entry of batch.entries) {
    const source = index.sources.find((row) => row.id === entry.sourceId && row.category === entry.category && row.validation === 'valid_png');
    if (!source) fail('P5_SOURCE_NOT_FOUND');
    if (seen.has(source.source_group_id)) fail('P5_DUPLICATE_SOURCE_GROUP');
    seen.add(source.source_group_id);
    let bytes; try { bytes = await readIndexedImage(source); }
    catch (error) { if (error.code === 'ENOENT') fail('P5_MATERIAL_UNAVAILABLE'); throw error; }
    if (inspectPng(bytes, imageLimits).sha256 !== source.sha256) fail('P5_SOURCE_CHANGED');
    if (calibration.has(source.sha256)) fail('P5_SOURCE_CALIBRATION_CONFLICT');
    if (await groupCollection(root, source.source_group_id) === 'calibration') fail('P5_SOURCE_CALIBRATION_CONFLICT');
    entries.push({ key: entry.key, category: entry.category, source_id: source.id, group: source.source_group_id, sha256: source.sha256, relative_path: source.relative_path, variants: entry.variants.map((variant) => ({ run_id: variant.runId, operation_id: variant.operationId, quota_grant: variant.quotaGrantId })) });
  }
  return {
    p5: batch.id,
    entries,
    projected_calls: { plan_sources: batch.entries.length, vision_max: batch.expected.vision_max, generations: batch.expected.generations, note: '每个原图最多 2 次规划视觉调用；每个变体 1 次生图 + 1 次审核' },
    quota: await singleQuota(probeHome, generation.maxRequests),
    grants: batch.grants.map((grant) => ({ id: grant.id, additional_requests: grant.additionalRequests, operation_ids: grant.operationIds.length })),
    keys_present: { image: Boolean(process.env.IMAGE_API_KEY), vision: Boolean(process.env.VISION_API_KEY) },
    no_external_calls: true,
    p5_batch_permitted: true,
    batch_permitted: false,
    training_eligible: false,
    auto_approve_permitted: false,
  };
}

async function loadStatus(service, runId) {
  try { return await service.singleStatus(runId); }
  catch (error) { if (['RUN_NOT_FOUND', 'SINGLE_NOT_FOUND'].includes(error.message)) return null; throw error; }
}
async function approve(service, runId, stage, operationId, reason) {
  const status = await service.singleStatus(runId); const prior = status.approvals.find((row) => row.stage === stage);
  return service.approveSingle(runId, { stage, fingerprint: status.fingerprint, actor: 'local-owner', reason: prior?.reason ?? reason, operationId: prior?.operationId ?? operationId, confirmUpload: true });
}
function grantFor(batch, variant) { const grant = batch.grants.find((row) => row.id === variant.quotaGrantId); if (!grant || !grant.operationIds.includes(variant.operationId)) fail('P5_BATCH_GRANT_MISMATCH'); return grant; }

export async function p5BatchStatus({ batch, service }) {
  const entries = []; const aggregate = { plans: 0, generated: 0, reviewed: 0, reviewUnknown: 0, unknown: 0, pending: 0 };
  for (const entry of batch.entries) {
    const plan = await loadStatus(service, entry.planRunId);
    const variants = [];
    for (const variant of entry.variants) {
      const child = await loadStatus(service, variant.runId);
      const states = child?.stages ?? {};
      if (states.generate?.state === 'stored') aggregate.generated++; else if (['unknown', 'not_sent', 'blocked'].includes(states.generate?.state)) aggregate.unknown++; else aggregate.pending++;
      if (states.review?.state === 'reviewed') aggregate.reviewed++;
      else if (['review_unknown', 'unknown'].includes(states.review?.state)) aggregate.reviewUnknown++;
      variants.push({ run_id: variant.runId, operation_id: variant.operationId, generate: states.generate?.state ?? 'not_started', review: states.review?.state ?? 'not_started', artifact_id: states.generate?.result?.artifact_id ?? null, output_sha256: states.generate?.result?.sha256 ?? null });
    }
    if (plan?.stages?.plan?.state === 'completed') aggregate.plans++;
    entries.push({ key: entry.key, category: entry.category, plan: plan?.stages?.plan?.state ?? 'not_started', variants });
  }
  return { p5: batch.id, entries, aggregate, p5_batch_permitted: true, batch_permitted: false, training_eligible: false };
}

export async function runP5Batch({ batch, service, onProgress = () => {} }) {
  const results = [];
  for (const entry of batch.entries) {
    await service.createSingle({ runId: entry.planRunId, sourceId: entry.sourceId, category: entry.category, instruction: '', collection: batch.collection, operationId: entry.planOperationId });
    await approve(service, entry.planRunId, 'plan', `${entry.planRunId}-plan-approval`, `P5 batch planning for ${entry.key}`);
    const plan = await service.executeSingle(entry.planRunId, { stage: 'plan' });
    if (plan.status !== 'planned') return { state: 'stopped', results, stop: { entry: entry.key, stage: 'plan', result: plan } };
    const maxIndex = Math.max(...entry.variants.map((variant) => variant.index));
    if (!Array.isArray(plan.variants) || plan.variants.length <= maxIndex) return { state: 'stopped', results, stop: { entry: entry.key, stage: 'plan', code: 'P5_PLAN_VARIANTS_INSUFFICIENT', available: plan.variants?.length ?? 0 } };
    for (const variant of entry.variants) {
      await service.selectVariant(entry.planRunId, { runId: variant.runId, variantIndex: variant.index, operationId: variant.operationId, quotaApproval: grantFor(batch, variant) });
      await approve(service, variant.runId, 'generate', `${variant.runId}-gen-approval`, `P5 batch generation for ${variant.operationId}`);
      const generation = await service.executeSingle(variant.runId, { stage: 'generate' });
      if (generation.state !== 'stored') return { state: 'stopped', results, stop: { entry: entry.key, variant: variant.operationId, stage: 'generate', result: generation } };
      await approve(service, variant.runId, 'review', `${variant.runId}-review-approval`, `P5 batch review for ${variant.operationId}`);
      const review = await service.executeSingle(variant.runId, { stage: 'review' });
      const status = await service.singleStatus(variant.runId);
      if (status.stages.review.state !== 'reviewed') return { state: 'stopped', results, stop: { entry: entry.key, variant: variant.operationId, stage: 'review', result: review } };
      const row = { entry: entry.key, category: entry.category, run_id: variant.runId, operation_id: variant.operationId, artifact_id: generation.artifact_id, output_sha256: generation.sha256, review_verdict: review.verdict, review_reason: review.reason_code };
      results.push(row); onProgress(row);
    }
  }
  return { state: 'completed', results };
}
