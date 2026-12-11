import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { root } from './common.mjs';
import { readIndexedImage } from '../lib/pilot/vision/dataset.mjs';
import { runP4Sample } from '../lib/pilot/vision/sample.mjs';
import { runRealProbe, recoverProbeOperation } from '../lib/pilot/real-probe.mjs';
import { SecureHttpsTransport } from '../lib/pilot/providers/secure-transport.mjs';
import { createVisionClient } from '../lib/pilot/vision/client.mjs';
import { reviewPair } from '../lib/pilot/vision/reviewer.mjs';
import { VisionCallLedger, limitVisionClient } from '../lib/pilot/vision/session.mjs';
import { assertRefinementEvidence } from '../lib/pilot/vision/refinement.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
try {
  const args = process.argv.slice(2);
  if (args.some((arg) => !['--confirm-real-call', '--bolt-visibility'].includes(arg)) || new Set(args).size !== args.length) throw new Error('INVALID_ARGUMENT');
  const refinement = args.includes('--bolt-visibility');
  if (!args.includes('--confirm-real-call')) throw new Error('P4_SAMPLE_CONFIRMATION_REQUIRED');
  if (!process.env.IMAGE_API_KEY || !process.env.VISION_API_KEY) throw new Error('API_KEY_REQUIRED');
  const scope = JSON.parse(await readFile(resolve(root, refinement ? 'config/pilot-p4-bolt-visibility.json' : 'config/pilot-p4-sample.json'), 'utf8'));
  if (scope.approved !== true || scope.batch_permitted !== false || !scope.source_upload_authorized || !scope.review_upload_authorized) throw new Error('SAMPLE_NOT_APPROVED');
  if (refinement) await assertRefinementEvidence({ scope, previousDirectory: resolve(root, scope.previousDirectory) });
  else {
    const planBytes = await readFile(resolve(root, scope.planFile)); if (sha(planBytes) !== scope.planSha256) throw new Error('SAMPLE_PLAN_CHANGED');
    const plan = JSON.parse(planBytes);
    if (plan.source_sha256 !== scope.sourceSha256 || plan.result?.status !== 'planned' || plan.result.variants?.[scope.variantIndex]?.instruction !== scope.instruction) throw new Error('SAMPLE_PLAN_CHANGED');
  }
  const index = JSON.parse(await readFile(resolve(root, scope.snapshot), 'utf8'));
  if (index.dataset_id !== scope.datasetId) throw new Error('SAMPLE_SOURCE_CONFLICT');
  const source = index.sources.find((row) => row.id === scope.sourceId); if (!source || source.sha256 !== scope.sourceSha256) throw new Error('SAMPLE_SOURCE_CONFLICT');
  const sourceBytes = await readIndexedImage(source);
  const generationConfig = JSON.parse(await readFile(resolve(root, 'config/pilot-provider.json'), 'utf8'));
  if (generationConfig.model !== scope.generationModel || generationConfig.baseUrl !== scope.baseUrl) throw new Error('SAMPLE_POLICY_CHANGED');
  const transport = new SecureHttpsTransport({ allowedHosts: scope.allowedHosts, timeoutMs: 120000 });
  await transport.checkTarget(`${scope.baseUrl}/images/edits`);
  const sampleHome = resolve(root, 'runtime-data/p4-samples', scope.id);
  const result = await runP4Sample({ home: sampleHome, scope, sourceBytes,
    recoverGeneration: ({ operationId }) => recoverProbeOperation({ home: resolve(root, 'runtime-data/pilot-real'), config: generationConfig, operationId, transport }),
    generate: ({ instruction, operationId }) => runRealProbe({ home: resolve(root, 'runtime-data/pilot-real'), config: generationConfig, apiKey: process.env.IMAGE_API_KEY, source: sourceBytes, transport, instruction, operationId, quotaApproval: scope.quotaApproval ?? null }),
    review: async ({ sourceBytes, resultBytes, instruction }) => {
      // 独立额度仅用于本次配对审核，不修改既有规划额度或调用记录。
      const calls = new VisionCallLedger(resolve(sampleHome, 'review-requests.sqlite'));
      try {
        const config = { baseUrl: scope.baseUrl, model: scope.reviewModel, maxRequests: scope.maxReviewRequests };
        const client = limitVisionClient({ ledger: calls, config, kind: 'review', client: createVisionClient({ ...config, apiKey: process.env.VISION_API_KEY, transport, controlHome: resolve(root, 'runtime-data/pilot-real') }) });
        return await reviewPair({ client, model: scope.reviewModel, promptVersion: refinement ? 'industrial-visibility-v3' : 'industrial-v2', sourceBytes, resultBytes, instruction, rule: scope.rule });
      } finally { calls.close(); }
    },
  });
  console.log(JSON.stringify({ output: sampleHome, ...result }, null, 2));
  if (result.state !== 'reviewed') process.exitCode = 2;
} catch (error) {
  const known = new Set(['INVALID_ARGUMENT', 'P4_SAMPLE_CONFIRMATION_REQUIRED', 'API_KEY_REQUIRED', 'SAMPLE_NOT_APPROVED', 'SAMPLE_PLAN_CHANGED', 'SAMPLE_SOURCE_CONFLICT', 'SAMPLE_POLICY_CHANGED', 'SAMPLE_OUTPUT_CONFLICT', 'SAMPLE_BUSY', 'SAMPLE_LEASE_LOST', 'PROBE_OPERATION_EXISTS', 'REQUEST_CAP_REACHED', 'PROBE_CONFIG_CHANGED', 'MATERIAL_CHANGED', 'REFINEMENT_EVIDENCE_CHANGED', 'REFINEMENT_FEEDBACK_REQUIRED', 'REFINEMENT_NOT_APPROVED', 'DNS_LOOKUP_FAILED', 'DNS_TIMEOUT', 'QUOTA_EXTENSION_INVALID', 'QUOTA_EXTENSION_CONFLICT']);
  console.error(JSON.stringify({ error: known.has(error.message) ? error.message : 'P4_SAMPLE_FAILED', auto_approve: false, batch_permitted: false })); process.exitCode = 2;
}
