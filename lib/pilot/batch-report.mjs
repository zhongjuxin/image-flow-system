import { DatabaseSync } from 'node:sqlite';
import { lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root } from '../../scripts/common.mjs';

function timing(values) { const rows = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b); return { measured: rows.length, averageMs: rows.length ? Math.round(rows.reduce((s, n) => s + n, 0) / rows.length) : null, p95Ms: rows.length ? rows[Math.max(0, Math.ceil(rows.length * .95) - 1)] : null }; }
async function callsAt(path) {
  try { const info = await lstat(path); if (!info.isFile() || info.isSymbolicLink()) throw Error('UNSAFE_CALL_DATABASE'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const db = new DatabaseSync(path, { readOnly: true });
  try { db.exec('PRAGMA busy_timeout=5000'); return db.prepare('SELECT state FROM calls').all(); } finally { db.close(); }
}
export async function reportBatch(service, manifest) {
  const rows = []; const categories = {}; const ai = { pass: 0, fail: 0, uncertain: 0, missing: 0 }; const human = { approved: 0, rejected: 0, deferred: 0, pending: 0 }; const times = []; let generated = 0; let failed = 0; let unknown = 0; let reviewUnknown = 0; let generationRequests = 0;
  for (const entry of manifest.entries) for (const variant of entry.variants) {
    categories[entry.source.category] ??= { candidates: 0, generated: 0, approved: 0, rejected: 0, deferred: 0, pending: 0, approvalRate: null };
    const category = categories[entry.source.category]; category.candidates++;
    let state; let artifact;
    try { state = await service.singleStatus(variant.runId); artifact = (await service.artifacts(variant.runId, { limit: 1 })).items[0]; }
    catch (error) { if (!['RUN_NOT_FOUND', 'SINGLE_NOT_FOUND'].includes(error.message)) throw error; }
    const generation = state?.stages.generate; const review = state?.stages.review;
    if (generation?.state === 'stored') { generated++; category.generated++; generationRequests += generation.result.request_count ?? 0; }
    else if (!state || ['blocked', 'failed', 'needs_human'].includes(generation?.state)) failed++;
    if (generation && ['unknown', 'running'].includes(generation.state)) unknown++;
    if (review && ['unknown', 'review_unknown', 'running'].includes(review.state)) reviewUnknown++;
    const verdict = review?.result?.verdict; if (Object.hasOwn(ai, verdict ?? '')) ai[verdict]++; else ai.missing++;
    const status = artifact?.status;
    if (generation?.state === 'stored') { const key = ['approved', 'rejected', 'deferred'].includes(status) ? status : 'pending'; human[key]++; category[key]++; }
    if (review?.result?.call_metrics?.elapsed_ms != null) times.push(review.result.call_metrics.elapsed_ms);
    rows.push({ runId: variant.runId, variantIndex: variant.index, category: entry.source.category, sourceGroup: entry.source.source_group_id, sourcePath: entry.source.path ?? null, sourceSha256: entry.source.sha256, artifactId: artifact?.artifact_id ?? null, revision: artifact?.revision ?? null, outputSha256: artifact?.sha256 ?? null, status: status ?? 'not_started', ai: verdict ?? null, aiReason: review?.result?.reason_code ?? null, generation: generation?.state ?? 'not_started', generationCode: generation?.result?.code ?? null, review: review?.state ?? 'not_started' });
  }
  for (const category of Object.values(categories)) category.approvalRate = (category.approved + category.rejected) ? category.approved / (category.approved + category.rejected) : null;
  const disagreements = rows.filter((r) => r.ai === 'pass' && r.status === 'rejected' || r.ai === 'fail' && r.status === 'approved');
  const uncertainDecisions = rows.filter((r) => r.ai === 'uncertain' && ['approved', 'rejected'].includes(r.status));
  let visionCompleted = 0; let visionUnknown = 0; let explicitReviewRetries = 0;
  for (const entry of manifest.entries) {
    for (const call of await callsAt(resolve(root, 'runtime-data/pilot', entry.planRunId, 'plan-calls.sqlite'))) { if (call.state === 'completed') visionCompleted++; else visionUnknown++; }
    for (const variant of entry.variants) {
      const path = resolve(root, 'runtime-data/pilot', variant.runId);
      visionCompleted += (await callsAt(resolve(path, 'review-calls.sqlite'))).filter((c) => c.state === 'completed').length;
      visionUnknown += (await callsAt(resolve(path, 'review-calls.sqlite'))).filter((c) => c.state !== 'completed').length;
      const { readdir } = await import('node:fs/promises'); let names = []; try { names = await readdir(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      for (const name of names.filter((n) => /^review-retry-.*\.sqlite$/.test(n))) { const retry = await callsAt(resolve(path, name)); explicitReviewRetries += retry.length; visionCompleted += retry.filter((c) => c.state === 'completed').length; visionUnknown += retry.filter((c) => c.state !== 'completed').length; }
    }
  }
  const blockers = [];
  if (human.pending) blockers.push('HUMAN_REVIEW_INCOMPLETE');
  if (human.deferred) blockers.push('HUMAN_REVIEW_DEFERRED');
  if (unknown || reviewUnknown || generated !== rows.length) blockers.push('EXECUTION_NOT_FINAL');
  if (failed) blockers.push('CANDIDATES_FAILED');
  let budgets = null;
  try { budgets = service.batches.status(manifest.id).budgets; } catch {}
  return { batchId: manifest.id, phase: manifest.phase, total: rows.length, generated, failed, unknown, reviewUnknown, ai, human, categories, disagreements, uncertainDecisions, reviewTiming: timing(times), budgets, requestEvidence: { generationImported: generationRequests, visionCompleted, visionUnknown, explicitReviewRetries, note: '规划attempts来自冻结结果，未知视觉调用不计作成功；真实金额与替换前规划需按原账本对账。' }, money: { verified: false, actualCost: null, currency: null, source: 'provider_statement_required' }, quality: { readyForNextPhase: false, blockers, passRateInformationalOnly: true, note: '通过率仅用于报告和复盘；P6 不自动授权 P7，金额须按账单核对。' }, rows, training_eligible: false };
}
