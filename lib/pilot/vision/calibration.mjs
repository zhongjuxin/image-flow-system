import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { VisionCache } from './cache.mjs';
import { planSource } from './planner.mjs';
import { runP4Sample } from './sample.mjs';
import { onceCalibrationStep } from './closeout.mjs';
import { visionImage } from './images.mjs';
import { selectCalibrationAttempt } from './retry.mjs';

export async function runCalibrationCase({ home, policy, sourceBytes, client, generate, review, retryApproval = null, probeHome = null, recoverGeneration = null }) {
  const image = visionImage(sourceBytes); if (image.metadata.sha256 !== policy.sourceSha256) throw new Error('CALIBRATION_SOURCE_CHANGED');
  await mkdir(home, { recursive: true });
  const cache = new VisionCache(resolve(home, 'plans.sqlite'));
  let planning;
  try {
    planning = await onceCalibrationStep({ home, policy, step: 'plan', run: () => planSource({ client, cache, model: policy.reviewModel, providerId: policy.providerId, promptVersion: 'industrial-v2', scenario: policy.rule.id, sourceSha256: policy.sourceSha256, sourceBytes, rule: policy.rule }) });
  } finally { cache.close(); }
  if (planning.state !== 'completed' || planning.value?.status !== 'planned') return { state: 'needs_human', category: policy.category, planning: planning.value, batch_permitted: false, approved: false };
  const instruction = planning.value.variants[0].instruction;
  const selected = await selectCalibrationAttempt({ home, policy, approval: retryApproval, probeHome });
  const sampleHome = selected.directory;
  const scope = { ...policy, id: selected.id, ...(retryApproval ? { retryApproval } : {}), approved: true, instruction, maxGenerationRequests: 1, maxReviewRequests: 1 };
  const result = await runP4Sample({ home: sampleHome, sourceBytes, scope, generate, review, recoverGeneration });
  return { ...result, category: policy.category, output: sampleHome, planning_cache_key: planning.value.cache_key };
}

export async function runNegativeControl({ home, policy, sourceBytes, instruction, review }) {
  const image = visionImage(sourceBytes); if (image.metadata.sha256 !== policy.sourceSha256) throw new Error('CALIBRATION_SOURCE_CHANGED');
  const step = await onceCalibrationStep({ home, policy: { ...policy, instruction, control: 'unedited-source' }, step: 'negative-control', run: () => review({ sourceBytes, resultBytes: sourceBytes, instruction }) });
  return { state: step.state, expected: 'fail', actual: step.value?.verdict ?? null, reason_code: step.value?.reason_code ?? null, provenance: 'synthetic', note: '原图作为未编辑结果的受控输入，不作为人工淘汰标签或真实生成缺陷样本。', generation_requests: 0, approved: false, batch_permitted: false };
}
