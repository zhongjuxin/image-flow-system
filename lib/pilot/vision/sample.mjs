import { DatabaseSync } from 'node:sqlite';
import { mkdir, readFile, lstat, link } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { inspectPng } from '../../files.mjs';
import { imageLimits } from '../tasks.mjs';
import { publishImage } from '../publication.mjs';
import { parseVerdict } from './contracts.mjs';
import { writeImmutableFile } from '../immutable-file.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');
const canonical = (value) => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])) : value;
const immutable = (path, bytes) => writeImmutableFile(path, bytes, { conflict: 'SAMPLE_OUTPUT_CONFLICT' });

export async function runP4Sample({ home, sourceBytes, scope, generate, review, recoverGeneration = null, checkpoint = () => {} }) {
  if (scope?.approved !== true || scope.maxGenerationRequests !== 1 || scope.maxReviewRequests !== 1 || !/^[A-Za-z0-9_-]{1,100}$/.test(scope.id)) throw new Error('SAMPLE_NOT_APPROVED');
  const source = inspectPng(sourceBytes, imageLimits); if (source.sha256 !== scope.sourceSha256) throw new Error('SAMPLE_SOURCE_CONFLICT');
  if (typeof scope.instruction !== 'string' || !scope.instruction.trim() || scope.instruction.length > 4000) throw new Error('INVALID_INSTRUCTION');
  await mkdir(home, { recursive: true }); if ((await lstat(home)).isSymbolicLink()) throw new Error('UNSAFE_SAMPLE_DIRECTORY');
  const database = resolve(home, 'sample.sqlite');
  try { if ((await lstat(database)).isSymbolicLink()) throw new Error('UNSAFE_SAMPLE_DIRECTORY'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const db = new DatabaseSync(database); let lease = null; let heartbeat;
  const publishGenerated = async (generated) => {
    const output = generated.outputBytes ?? await readFile(resolve(generated.workspace, 'output.png'));
    const metadata = inspectPng(output, imageLimits);
    if (metadata.sha256 !== generated.output_sha256 || generated.model !== scope.generationModel || (generated.instruction && generated.instruction !== scope.instruction)) throw new Error('SAMPLE_OUTPUT_CONFLICT');
    const published = await publishImage({ directory: home, attemptId: scope.id, bytes: output, assertLease });
    try { await link(resolve(home, published.path), resolve(home, 'output.png')); } catch (error) { if (error.code !== 'EEXIST') throw error; await immutable(resolve(home, 'output.png'), output); }
    return { output_sha256: published.sha256, output_bytes: published.bytes, generation_probe_id: generated.probe_id ?? null, generation_workspace: generated.workspace ?? null, generation_usage: generated.usage ?? null, generation_elapsed_ms: generated.elapsed_ms ?? null };
  };
  const tx = (fn) => { db.exec('BEGIN IMMEDIATE'); try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } };
  const row = () => db.prepare('SELECT * FROM sample WHERE id=1').get();
  const assertLease = () => { const value = row(); if (value.owner !== lease || value.lease_until <= Date.now()) throw new Error('SAMPLE_LEASE_LOST'); };
  const save = (state, data) => tx(() => { assertLease(); db.prepare('UPDATE sample SET state=?,data=? WHERE id=1').run(state, JSON.stringify(data)); });
  const result = (state, data) => ({ ...data, sample_id: scope.id, state, model: scope.generationModel, review_model: scope.reviewModel, source_sha256: source.sha256, instruction: scope.instruction, approved: false, auto_approve_permitted: false, training_eligible: false, batch_permitted: false });
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS sample(id INTEGER PRIMARY KEY CHECK(id=1),fingerprint TEXT NOT NULL,state TEXT NOT NULL,data TEXT NOT NULL,owner TEXT,lease_until INTEGER NOT NULL DEFAULT 0);');
    const fingerprint = sha(JSON.stringify(canonical(scope)));
    await immutable(resolve(home, 'source.png'), sourceBytes);
    tx(() => {
      const old = row();
      if (old && old.fingerprint !== fingerprint) throw new Error('SAMPLE_POLICY_CHANGED');
      if (old?.owner && old.lease_until > Date.now()) throw new Error('SAMPLE_BUSY');
      if (!old) db.prepare("INSERT INTO sample(id,fingerprint,state,data) VALUES(?,?,'ready','{}')").run(1, fingerprint);
      lease = randomUUID(); db.prepare('UPDATE sample SET owner=?,lease_until=? WHERE id=1').run(lease, Date.now() + 15 * 60 * 1000);
    });
    heartbeat = setInterval(() => { try { assertLease(); db.prepare('UPDATE sample SET lease_until=? WHERE id=1 AND owner=?').run(Date.now() + 15 * 60 * 1000, lease); } catch {} }, 10000);
    let current = row(); let data = JSON.parse(current.data);
    if (recoverGeneration && ['generating', 'generation_unknown'].includes(current.state)) {
      const recovered = await recoverGeneration({ operationId: scope.id, probeId: data.generation_probe_id ?? null });
      if (recovered?.ok && recovered.state === 'stored') { data = { ...data, ...await publishGenerated(recovered) }; save('generated', data); current = row(); }
    }
    const outputPath = resolve(home, 'output.png');
    if (['generated', 'reviewing', 'reviewed', 'review_unknown'].includes(current.state)) {
      const bytes = await readFile(outputPath); inspectPng(bytes, imageLimits); if (sha(bytes) !== data.output_sha256) throw new Error('SAMPLE_OUTPUT_CONFLICT');
    }
    if (current.state === 'reviewed') { const checked = result('reviewed', data); await immutable(resolve(home, 'result.json'), Buffer.from(JSON.stringify(checked, null, 2) + '\n')); return checked; }
    if (['generation_unknown', 'generation_not_sent', 'generation_blocked', 'generation_failed', 'review_unknown'].includes(current.state)) return result(current.state, data);
    if (current.state === 'generating') { data = { ...data, code: 'INTERRUPTED_GENERATION' }; save('generation_unknown', data); return result('generation_unknown', data); }
    if (current.state === 'reviewing') { data = { ...data, code: 'INTERRUPTED_REVIEW' }; save('review_unknown', data); return result('review_unknown', data); }
    if (current.state === 'ready') {
      try { await lstat(outputPath); throw new Error('SAMPLE_OUTPUT_CONFLICT'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      await immutable(resolve(home, 'scope.json'), Buffer.from(JSON.stringify(scope, null, 2) + '\n'));
      data = { generation_requests: 1, review_requests: 0 }; save('generating', data);
      let generated;
      try { generated = await generate({ sourceBytes, instruction: scope.instruction, operationId: scope.id }); }
      catch (error) {
        if (error.request_sent === false && error.acceptance === 'not_accepted' && ['REQUEST_CAP_REACHED', 'PROBE_CONFIG_CHANGED', 'QUOTA_EXTENSION_INVALID', 'QUOTA_EXTENSION_CONFLICT'].includes(error.message)) {
          data = { ...data, generation_requests: 0, code: error.message, request_sent: false }; save('generation_blocked', data); return result('generation_blocked', data);
        }
        data = { ...data, code: 'GENERATION_OUTCOME_UNKNOWN' }; save('generation_unknown', data); return result('generation_unknown', data);
      }
      if (!generated?.ok || generated.state !== 'stored') {
        const failedState = generated?.state === 'not_sent' && generated?.request_sent === false ? 'generation_not_sent' : 'generation_unknown';
        data = { ...data, code: failedState === 'generation_not_sent' ? 'GENERATION_NOT_SENT' : 'GENERATION_OUTCOME_UNKNOWN', generation_probe_id: generated?.probe_id ?? null, generation_workspace: generated?.workspace ?? null, generation_http_status: Number.isInteger(generated?.http_status) ? generated.http_status : null, generation_diagnosis: /^[A-Z_]+$/.test(generated?.diagnosis ?? '') ? generated.diagnosis : null, generation_failure_phase: ['prepare', 'submit', 'parse', 'download', 'store'].includes(generated?.failure_phase) ? generated.failure_phase : null }; save(failedState, data); return result(failedState, data);
      }
      data = { ...data, generation_probe_id: generated.probe_id ?? null, generation_workspace: generated.workspace ?? null }; save('generating', data);
      data = { ...data, ...await publishGenerated(generated) };
      save('generated', data); await checkpoint({ phase: 'output_stored' });
    }
    data = { ...data, review_requests: 1 }; save('reviewing', data);
    let verdict;
    try { verdict = await review({ sourceBytes, resultBytes: await readFile(outputPath), instruction: scope.instruction }); }
    catch { data = { ...data, code: 'REVIEW_OUTCOME_UNKNOWN' }; save('review_unknown', data); return result('review_unknown', data); }
    if (verdict?.reason_code === 'REVIEW_CALL_FAILED') { data = { ...data, code: 'REVIEW_OUTCOME_UNKNOWN' }; save('review_unknown', data); return result('review_unknown', data); }
    const parsed = parseVerdict({ verdict: verdict?.verdict, reason_code: verdict?.reason_code, ...(verdict?.notes !== undefined ? { notes: verdict.notes } : {}), ...(verdict?.defect_visibility !== undefined ? { defect_visibility: verdict.defect_visibility } : {}) }, { visibilityRequired: scope.rule?.visibility?.required === true });
    data = { ...data, review: parsed, ...(verdict?.call_metrics ? { review_call_metrics: verdict.call_metrics } : {}) }; save('reviewed', data); await checkpoint({ phase: 'review_committed' });
    const checked = result('reviewed', data); await immutable(resolve(home, 'result.json'), Buffer.from(JSON.stringify(checked, null, 2) + '\n')); return checked;
  } finally {
    clearInterval(heartbeat);
    if (lease) db.prepare('UPDATE sample SET owner=NULL,lease_until=0 WHERE id=1 AND owner=?').run(lease);
    db.close();
  }
}
