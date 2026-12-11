import { readFile, writeFile, mkdir, lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { root } from './common.mjs';
import { currentHumanDecision, readSampleEvidence, readPendingSample, evaluateP4Closeout, onceCalibrationStep } from '../lib/pilot/vision/closeout.mjs';
import { runCalibrationCase, runNegativeControl } from '../lib/pilot/vision/calibration.mjs';
import { currentCandidates, assertCandidate } from '../lib/pilot/vision/candidates.mjs';
import { prepareCalibrationMaterials, calibrationFailure } from '../lib/pilot/vision/preflight.mjs';
import { SecureHttpsTransport } from '../lib/pilot/providers/secure-transport.mjs';
import { createVisionClient } from '../lib/pilot/vision/client.mjs';
import { VisionCallLedger, limitVisionClient } from '../lib/pilot/vision/session.mjs';
import { reviewPair } from '../lib/pilot/vision/reviewer.mjs';
import { runRealProbe, recoverProbeOperation } from '../lib/pilot/real-probe.mjs';

async function report(home, config, retryApprovals) {
  const records = []; const controls = []; const blocked = [];
  const cases = await currentCandidates(root);
  for (const item of cases) {
    try {
      const evidence = await readSampleEvidence(item.directory); assertCandidate(item, evidence); const human = await currentHumanDecision(item.directory);
      records.push({ sample_id: item.id, category: item.category, state: evidence.result.state, ai: evidence.result.review?.verdict, human: human?.decision ?? null, provenance: human ? 'human' : 'unlabeled', instructionKnown: true, ms: evidence.result.review_call_metrics?.elapsed_ms ?? null, output: resolve(item.directory, 'output.png'), output_sha256: evidence.output.sha256, supersedes: item.supersedes ?? null, attemptNo: item.attemptNo ?? 1, ...(item.retry_authorized ? { retry_authorized: true, predecessor_state: item.predecessor_state } : {}) });
    } catch (error) {
      let pending;
      try { pending = await readPendingSample(item.directory); } catch { pending = { state: 'evidence_not_ready', needs_reconciliation: true }; }
      if (error.code !== 'ENOENT' && pending.state === 'not_run') pending = { state: 'evidence_not_ready', needs_reconciliation: true };
      blocked.push({ category: item.category, ...pending, attemptNo: item.attemptNo ?? 1, ...(item.retry_authorized ? { retry_authorized: true, predecessor_state: item.predecessor_state } : {}) });
    }
  }
  try { const value = JSON.parse(await readFile(resolve(home, 'controls.json'), 'utf8')); controls.push(...value); } catch (error) { if (error.code !== 'ENOENT') blocked.push({ category: 'controls', state: 'invalid_evidence' }); }
  const policy = JSON.parse(await readFile(resolve(root, 'config/pilot-single.json'), 'utf8'));
  return { ...evaluateP4Closeout({ records, controls, acceptance: policy.p4Acceptance }), records, pending: blocked, model: config.reviewModel, generation_model: config.generationModel };
}
let phase = 'arguments';
try {
  const args = process.argv.slice(2);
  if (args.length > 1 || args.some((arg) => !['--status', '--preflight', '--network-check', '--confirm-real-calls'].includes(arg))) throw new Error('INVALID_ARGUMENT');
  if (!args.length) throw new Error('CALIBRATION_CONFIRMATION_REQUIRED');
  phase = 'configuration';
  const config = JSON.parse(await readFile(resolve(root, 'config/pilot-p4-calibration.json'), 'utf8'));
  const home = resolve(root, 'runtime-data/p4-calibration', config.id);
  const retryConfig = JSON.parse(await readFile(resolve(root, 'config/pilot-p4-retries.json'), 'utf8'));
  if (retryConfig.calibrationId !== config.id || retryConfig.batch_permitted !== false || !Array.isArray(retryConfig.approvals)) throw new Error('RETRY_NOT_APPROVED');
  const retryApprovals = [...retryConfig.approvals.filter((approval) => !(retryConfig.recoveries ?? []).some((row) => row.previousSampleId === approval.previousSampleId)), ...(retryConfig.recoveries ?? []), ...(retryConfig.quotaRecoveries ?? [])];
  if (args[0] === '--status') console.log(JSON.stringify(await report(home, config, retryApprovals), null, 2));
  else if (args[0] === '--network-check') {
    phase = 'network';
    const target = await new SecureHttpsTransport({ allowedHosts: config.allowedHosts, timeoutMs: 10000 }).checkTarget(`${config.baseUrl}/images/edits`);
    console.log(JSON.stringify({ network_ready: true, hostname: target.hostname, external_calls_started: false, http_requests: 0, batch_permitted: false }, null, 2));
  } else {
    if (args[0] !== '--preflight' && (!process.env.IMAGE_API_KEY || !process.env.VISION_API_KEY)) { phase = 'credentials'; throw new Error('API_KEY_REQUIRED'); }
    if (!config.approved || config.batch_permitted !== false || !config.source_upload_authorized || !config.review_upload_authorized || config.cases.length !== 4 || config.maxGenerationRequests !== 4 || config.maxVisionRequests !== 13) throw new Error('CALIBRATION_NOT_APPROVED');
    const index = JSON.parse(await readFile(resolve(root, config.snapshot), 'utf8')); if (index.dataset_id !== config.datasetId) throw new Error('CALIBRATION_SOURCE_CHANGED');
    const rules = JSON.parse(await readFile(resolve(root, 'config/data-one-rules.json'), 'utf8')); if (!rules.approved || rules.version !== config.rulesVersion) throw new Error('CALIBRATION_RULES_CHANGED');
    const generation = JSON.parse(await readFile(resolve(root, 'config/pilot-provider.json'), 'utf8'));
    if (generation.model !== config.generationModel || generation.baseUrl !== config.baseUrl) throw new Error('CALIBRATION_POLICY_CHANGED');
    phase = 'materials';
    const { materials, negativeBytes } = await prepareCalibrationMaterials({ config, index, rules });
    if (args[0] === '--preflight') {
      console.log(JSON.stringify({ materials_ready: true, selected_sources: materials.length, control_sources: 1, external_calls_started: false, batch_permitted: false, auto_approve: false }, null, 2));
    } else {
    phase = 'network';
    await new SecureHttpsTransport({ allowedHosts: config.allowedHosts, timeoutMs: 10000 }).checkTarget(`${config.baseUrl}/images/edits`);
    phase = 'execute';
    await mkdir(home, { recursive: true }); if ((await lstat(home)).isSymbolicLink()) throw new Error('UNSAFE_CALIBRATION_DIRECTORY');
    const calls = new VisionCallLedger(resolve(home, 'vision-requests.sqlite'));
    try {
      const quotaApproval = JSON.parse(await readFile(resolve(root, 'config/pilot-p4-quota.json'), 'utf8'));
      const transport = new SecureHttpsTransport({ allowedHosts: config.allowedHosts, timeoutMs: 120000 });
      const vision = { baseUrl: config.baseUrl, model: config.reviewModel, maxRequests: config.maxVisionRequests };
      const client = createVisionClient({ ...vision, apiKey: process.env.VISION_API_KEY, transport, controlHome: resolve(root, 'runtime-data/pilot-real') });
      const planningClient = limitVisionClient({ ledger: calls, config: vision, kind: 'plan', client });
      const reviewClient = limitVisionClient({ ledger: calls, config: vision, kind: 'review', client });
      const controlsStep = await onceCalibrationStep({ home: resolve(home, 'control-evidence'), policy: config, step: 'all-controls', run: async () => {
        const negative = await runNegativeControl({ home: resolve(home, 'negative-control'), policy: { ...config.negativeControl, reviewModel: config.reviewModel }, sourceBytes: negativeBytes, instruction: config.negativeControl.instruction, review: (input) => reviewPair({ ...input, client: reviewClient, model: config.reviewModel, promptVersion: 'industrial-v2', rule: rules.categories.find((rule) => rule.category === '漏油') }) });
        const uncertain = await reviewPair({ client: reviewClient, model: config.reviewModel, promptVersion: 'industrial-v2', sourceBytes: negativeBytes, resultBytes: negativeBytes, instruction: null });
        return [negative, { expected: 'uncertain', actual: uncertain.verdict, provenance: 'local_guard', reason_code: uncertain.reason_code, external_requests: 0 }];
      } });
      if (controlsStep.state !== 'completed') throw new Error('CALIBRATION_CONTROL_UNKNOWN');
      try { await writeFile(resolve(home, 'controls.json'), JSON.stringify(controlsStep.value, null, 2) + '\n', { flag: 'wx' }); } catch (error) { if (error.code !== 'EEXIST') throw error; const prior = JSON.parse(await readFile(resolve(home, 'controls.json'), 'utf8')); if (JSON.stringify(prior) !== JSON.stringify(controlsStep.value)) throw new Error('CALIBRATION_EVIDENCE_CHANGED'); }
      if (!controlsStep.value.some((row) => row.expected === 'fail' && row.actual === 'fail')) throw new Error('CALIBRATION_CONTROL_NOT_PASSED');
      for (const { item, source, bytes } of materials) {
        const categoryRule = rules.categories.find((row) => row.category === item.category); if (!categoryRule) throw new Error('CALIBRATION_RULES_CHANGED');
        const rule = { ...categoryRule, ...rules.common, approved: true, version: rules.version };
        const policy = { ...item, generationModel: config.generationModel, reviewModel: config.reviewModel, providerId: config.baseUrl, rule };
        const outcome = await runCalibrationCase({ home: resolve(home, item.id), policy, sourceBytes: bytes, client: planningClient, retryApproval: retryApprovals.find((row) => row.previousSampleId === item.id), probeHome: resolve(root, 'runtime-data/pilot-real'),
          recoverGeneration: ({ operationId }) => recoverProbeOperation({ home: resolve(root, 'runtime-data/pilot-real'), config: generation, operationId, transport }),
          generate: ({ instruction, operationId }) => runRealProbe({ home: resolve(root, 'runtime-data/pilot-real'), config: generation, apiKey: process.env.IMAGE_API_KEY, source: bytes, instruction, operationId, transport, quotaApproval: quotaApproval.operationIds.includes(operationId) ? quotaApproval : null }),
          review: (input) => reviewPair({ ...input, client: reviewClient, model: config.reviewModel, promptVersion: 'industrial-v2', rule }),
        });
        console.log(JSON.stringify({ category: item.category, state: outcome.state, output: outcome.output, ai: outcome.review?.verdict, approved: false }));
        if (outcome.state !== 'reviewed') break;
      }
      const status = await report(home, config, retryApprovals); const path = resolve(home, `report-${randomUUID()}.json`); await writeFile(path, JSON.stringify(status, null, 2) + '\n', { flag: 'wx' });
      console.log(JSON.stringify({ ...status, report: path, vision_calls: calls.stats() }, null, 2));
    } finally { calls.close(); }
    }
  }
} catch (error) {
  console.error(JSON.stringify(calibrationFailure(error, phase))); process.exitCode = 2;
}
