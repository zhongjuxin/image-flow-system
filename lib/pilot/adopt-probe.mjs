import { readFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { inspectPng } from '../files.mjs';
import { imageLimits, validateTask } from './tasks.mjs';
import { publishImage } from './publication.mjs';
import { root } from '../../scripts/common.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function adoptProbe({ directory, ledger, probeDirectory, task: boundTask = null, maxRequests = 10, contractSha256 = null, ruleVersion = null, checkpoint = () => {} }) {
  let resultBytes;
  try { resultBytes = await readFile(resolve(probeDirectory, 'recovered-result.json')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; resultBytes = await readFile(resolve(probeDirectory, 'result.json')); }
  const result = JSON.parse(resultBytes.toString('utf8'));
  if (result.ok !== true || result.state !== 'stored' || result.mode !== 'production_probe') throw new Error('PROBE_NOT_SUCCESSFUL');
  if (result.request_reserved !== true) throw new Error('PROBE_NOT_RESERVED');
  let request = null;
  try { request = JSON.parse(await readFile(resolve(probeDirectory, 'request.json'), 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const instruction = result.instruction ?? request?.instruction;
  if (typeof instruction !== 'string' || !instruction.trim() || instruction.length > 4000 || (request?.instruction && request.instruction !== instruction) || typeof result.model !== 'string' || !result.model.trim()) throw new Error('PROBE_INSTRUCTION_REQUIRED');
  const output = await readFile(resolve(probeDirectory, 'output.png')); const source = await readFile(resolve(probeDirectory, 'source.png'));
  const outputMeta = inspectPng(output, imageLimits); const sourceMeta = inspectPng(source, imageLimits);
  if (outputMeta.sha256 !== result.output_sha256 || sourceMeta.sha256 !== result.source_sha256 || (result.output_bytes != null && result.output_bytes !== outputMeta.bytes)) throw new Error('PROBE_HASH_MISMATCH');
  const probeId = result.probe_id ?? request?.probe_id;
  if (typeof probeId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(probeId)) throw new Error('PROBE_ID_REQUIRED');
  const relativePath = relative(root, resolve(probeDirectory, 'source.png')).split('\\').join('/');
  if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath)) throw new Error('SOURCE_PATH_NOT_ALLOWED');
  const identity = sha(probeId).slice(0, 24); const sourceId = sourceMeta.sha256.slice(0, 24);
  const task = boundTask ?? { task_id: `real-${identity}`, source_id: `source-${sourceId}-${identity}`, source_group_id: `source-${sourceId}`, split: 'test', source_path: relativePath, source_sha256: sourceMeta.sha256, scenario_id: 'provider-edit-v1', variant_index: 0, instruction, preserve_attributes: [], rights: { external_upload_authorized: true, training_use_authorized: false }, simulation_fixture: false };
  validateTask(task);
  if (task.source_sha256 !== sourceMeta.sha256 || task.instruction !== instruction || task.simulation_fixture !== false || task.rights.external_upload_authorized !== true || task.rights.training_use_authorized !== false) throw new Error('PROBE_TASK_CONFLICT');
  if (inspectPng(await readFile(resolve(root, task.source_path)), imageLimits).sha256 !== sourceMeta.sha256) throw new Error('PROBE_HASH_MISMATCH');
  ledger.setMode('production'); ledger.configure({ maxRequests, budgetMicros: maxRequests, unitReserveMicros: 1 }); ledger.register([task]);
  const lease = ledger.acquireRun(randomUUID());
  try {
    const proof = { probe_id: probeId, model: result.model, instruction, source_sha256: sourceMeta.sha256, output_sha256: outputMeta.sha256, result_sha256: sha(resultBytes), ...(contractSha256 ? { contract_sha256: contractSha256, rule_version: ruleVersion, prompt_version: 'single-v1' } : {}) };
    const attempt = ledger.prepareProbeImport(task.task_id, proof, lease);
    await checkpoint({ phase: 'import_reserved' });
    const published = await publishImage({ directory, attemptId: attempt.attempt_id, bytes: output, assertLease: () => ledger.assertRun(lease) });
    const artifact = ledger.addArtifact(attempt.attempt_id, published, lease, { settle: true });
    return { mode: ledger.mode(), training_eligible: false, model: result.model, artifact_id: artifact.artifact_id, attempt_id: attempt.attempt_id, task_id: task.task_id, sha256: artifact.sha256, request_count: ledger.getAttempt(attempt.attempt_id).request_count, run_directory: directory };
  } finally { ledger.releaseRun(lease); }
}

export async function adoptAndVerify({ directory, ledger, probeDirectory, actor = 'local-owner', approve = false }) {
  const adopted = await adoptProbe({ directory, ledger, probeDirectory });
  const artifact = ledger.artifact(adopted.artifact_id);
  if (approve) ledger.review({ artifactId: artifact.artifact_id, revision: artifact.revision, decision: 'approve', actor, reason: 'P3 real probe acceptance (administrative)', operationId: `p3-adopt-${artifact.artifact_id}` });
  const { exportPilot, verifyExportForUse } = await import('./export.mjs');
  const pkg = await exportPilot({ directory, ledger });
  const verified = await verifyExportForUse({ directory, ledger, exportId: pkg.export_id });
  return { ...adopted, export_id: pkg.export_id, export_directory: pkg.directory, verified_count: verified.count };
}
