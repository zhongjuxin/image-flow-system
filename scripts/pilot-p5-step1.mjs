import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root } from './common.mjs';
import { PilotService } from '../lib/pilot/service.mjs';
import { singleQuota } from '../lib/pilot/single.mjs';
import { readIndexedImage } from '../lib/pilot/vision/dataset.mjs';
import { currentCandidates } from '../lib/pilot/vision/candidates.mjs';
import { readSampleEvidence } from '../lib/pilot/vision/closeout.mjs';
import { inspectPng } from '../lib/files.mjs';
import { imageLimits } from '../lib/pilot/tasks.mjs';

function fail(code) { throw new Error(code); }
function codeOf(error) { if (error.code === 'ENOENT') return 'P5_MATERIAL_UNAVAILABLE'; return /^[A-Z][A-Z0-9_]*$/.test(error.message) ? error.message : 'P5_STEP1_FAILED'; }
async function loadConfig() {
  const config = JSON.parse(await readFile(resolve(root, 'config/pilot-p5-step1.json'), 'utf8'));
  const policy = JSON.parse(await readFile(resolve(root, 'config/pilot-single.json'), 'utf8'));
  const generation = JSON.parse(await readFile(resolve(root, 'config/pilot-provider.json'), 'utf8'));
  if (config.approved !== true || config.batch_permitted !== false || config.training_eligible !== false || config.auto_approve_permitted !== false) fail('P5_NOT_APPROVED');
  if (config.collection !== 'unassigned' || config.quotaApproval?.approved !== true || config.quotaApproval?.additionalRequests !== 1 || config.quotaApproval?.previousLimit !== generation.maxRequests || !Array.isArray(config.quotaApproval?.operationIds) || !config.quotaApproval.operationIds.includes(config.operationIds.generate)) fail('P5_QUOTA_NOT_APPROVED');
  return { config, policy, generation };
}
async function loadSource(config, policy) {
  const index = JSON.parse(await readFile(resolve(root, policy.snapshot), 'utf8'));
  const source = index.sources.find((row) => row.id === config.sourceId && row.category === config.category && row.validation === 'valid_png');
  if (!source) fail('P5_SOURCE_NOT_FOUND');
  let bytes;
  try { bytes = await readIndexedImage(source); }
  catch (error) { if (error.code === 'ENOENT') fail('P5_MATERIAL_UNAVAILABLE'); throw error; }
  const metadata = inspectPng(bytes, imageLimits);
  if (metadata.sha256 !== source.sha256) fail('P5_SOURCE_CHANGED');
  const calibration = new Set();
  try { for (const candidate of await currentCandidates(root)) calibration.add((await readSampleEvidence(candidate.directory)).source.sha256); }
  catch { fail('P5_CALIBRATION_EVIDENCE_CHANGED'); }
  if (calibration.has(source.sha256)) fail('P5_SOURCE_CALIBRATION_CONFLICT');
  return { index, source, bytes };
}
async function loadStatus(service, runId) {
  try { return await service.singleStatus(runId); }
  catch (error) { if (['RUN_NOT_FOUND', 'SINGLE_NOT_FOUND'].includes(error.message)) return null; throw error; }
}
async function approve(service, runId, stage, operationId, reason) {
  const status = await service.singleStatus(runId); const prior = status.approvals.find((row) => row.stage === stage);
  return service.approveSingle(runId, { stage, fingerprint: status.fingerprint, actor: 'local-owner', reason: prior?.reason ?? reason, operationId: prior?.operationId ?? operationId, confirmUpload: true });
}
async function run(service, context) {
  const { config } = context;
  await service.createSingle({ runId: config.planRunId, sourceId: config.sourceId, category: config.category, instruction: '', collection: config.collection, operationId: config.operationIds.plan });
  await approve(service, config.planRunId, 'plan', 'p5-step1-plan-approval', 'P5 step 1: planning for frozen source');
  const plan = await service.executeSingle(config.planRunId, { stage: 'plan' });
  if (plan.status !== 'planned') { console.log(JSON.stringify({ stage: 'plan', result: plan, human_review_required: false, batch_permitted: false, training_eligible: false, auto_approve_permitted: false }, null, 2)); process.exitCode = 2; return; }
  await service.selectVariant(config.planRunId, { runId: config.generateRunId, variantIndex: 0, operationId: config.operationIds.generate, quotaApproval: config.quotaApproval });
  await approve(service, config.generateRunId, 'generate', 'p5-step1-gen-approval', 'P5 step 1: one generation for frozen instruction');
  const generation = await service.executeSingle(config.generateRunId, { stage: 'generate' });
  if (generation.state !== 'stored') { console.log(JSON.stringify({ stage: 'generate', result: generation, human_review_required: false, batch_permitted: false, training_eligible: false, auto_approve_permitted: false }, null, 2)); process.exitCode = 2; return; }
  await approve(service, config.generateRunId, 'review', 'p5-step1-review-approval', 'P5 step 1: one paired review');
  const review = await service.executeSingle(config.generateRunId, { stage: 'review' });
  const status = await service.singleStatus(config.generateRunId);
  const complete = status.stages.review.state === 'reviewed';
  console.log(JSON.stringify({ p5: config.id, plan: { status: plan.status, attempts: plan.attempts, cached: plan.cached }, generation: { state: generation.state, artifact_id: generation.artifact_id, output_sha256: generation.sha256, usage: generation.usage ?? null, actual_cost: null, currency: null }, review, stage_states: status.stages, approvals: status.approvals.map(({ stage, operationId }) => ({ stage, operationId })), quota: status.quota, human_review_required: complete, batch_permitted: false, training_eligible: false, auto_approve_permitted: false }, null, 2));
  if (!complete) process.exitCode = 2;
}
let phase = 'arguments';
try {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !['--preflight', '--status', '--confirm-p5', '--resume'].includes(args[0])) fail('INVALID_ARGUMENT');
  phase = 'configuration';
  const { config, policy, generation } = await loadConfig(); const service = new PilotService();
  if (args[0] === '--preflight') {
    phase = 'material';
    const { source } = await loadSource(config, policy);
    const quota = await singleQuota(service.probeHome, generation.maxRequests);
    console.log(JSON.stringify({ p5: config.id, source: { id: source.id, category: source.category, group: source.source_group_id, sha256: source.sha256, relative_path: source.relative_path }, collection: config.collection, plan_run: config.planRunId, generate_run: config.generateRunId, operation_ids: config.operationIds, quota, extension: { id: config.quotaApproval.id, additional_requests: config.quotaApproval.additionalRequests, operation_ids: config.quotaApproval.operationIds }, projected_calls: { vision_max: 3, image: 1, note: 'plan up to 2 + review 1; generation 1' }, keys_present: { image: Boolean(process.env.IMAGE_API_KEY), vision: Boolean(process.env.VISION_API_KEY) }, no_external_calls: true, batch_permitted: false, training_eligible: false, auto_approve_permitted: false }, null, 2));
  } else if (args[0] === '--status') {
    const plan = await loadStatus(service, config.planRunId); const generated = await loadStatus(service, config.generateRunId);
    console.log(JSON.stringify({ p5: config.id, plan: plan ? { fingerprint: plan.fingerprint, stages: plan.stages } : null, generation: generated ? { fingerprint: generated.fingerprint, stages: generated.stages, quota: generated.quota } : null, human_review_required: generated?.stages?.review?.state === 'reviewed', batch_permitted: false, training_eligible: false }, null, 2));
  } else {
    if (!process.env.IMAGE_API_KEY || !process.env.VISION_API_KEY) fail('API_KEY_REQUIRED');
    phase = 'material';
    await loadSource(config, policy);
    phase = 'execute'; await run(service, { config });
  }
} catch (error) {
  console.error(JSON.stringify({ error: codeOf(error), phase, batch_permitted: false, training_eligible: false, auto_approve_permitted: false }));
  process.exitCode = 2;
}
