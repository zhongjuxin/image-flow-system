import { readPendingSample } from './closeout.mjs';
import { resolve } from 'node:path';
import { readFile, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export async function selectCalibrationAttempt({ home, policy, approval = null, probeHome = null }) {
  if (!approval) return { id: policy.id, directory: resolve(home, 'sample'), attemptNo: 1 };
  const recovery = approval.attemptNo === 3 && approval.predecessorAttemptNo === 2 && approval.cause === 'DNS_LOOKUP_FAILED' && /^[a-f0-9]{64}$/.test(approval.predecessorScopeSha256 ?? '');
  if (approval.approved !== true || approval.previousSampleId !== policy.id || approval.sourceSha256 !== policy.sourceSha256 || !(approval.attemptNo === 2 || recovery) || approval.maxGenerationRequests !== 1 || approval.duplicate_charge_risk_accepted !== true || typeof approval.evidenceRef !== 'string' || !approval.evidenceRef.trim() || !/^[A-Za-z0-9_-]{1,100}$/.test(approval.retryId ?? '') || approval.retryId === policy.id) throw new Error('RETRY_NOT_APPROVED');
  const previousDirectory = resolve(home, recovery ? 'sample-attempt-2' : 'sample');
  const previous = await readPendingSample(previousDirectory);
  if (previous.state !== 'generation_unknown') throw new Error('RETRY_PREDECESSOR_NOT_UNKNOWN');
  const quotaRecovery = approval.attemptNo === 2 && approval.cause === 'REQUEST_CAP_REACHED';
  if (quotaRecovery) {
    if (!probeHome || approval.predecessorAttemptNo !== 1 || !/^[a-f0-9]{64}$/.test(approval.predecessorScopeSha256 ?? '')) throw new Error('RETRY_NOT_APPROVED');
    const scopePath = resolve(previousDirectory, 'scope.json'); const bytes = await readFile(scopePath); const scope = JSON.parse(bytes);
    if (createHash('sha256').update(bytes).digest('hex') !== approval.predecessorScopeSha256 || scope.id !== policy.id || scope.sourceSha256 !== policy.sourceSha256) throw new Error('RETRY_PREDECESSOR_EVIDENCE_CONFLICT');
    const path = resolve(probeHome, 'requests.sqlite'); if ((await lstat(path)).isSymbolicLink()) throw new Error('RETRY_PREDECESSOR_EVIDENCE_CONFLICT');
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const found = db.prepare('SELECT 1 FROM operations WHERE operation_id=?').get(policy.id); const quota = db.prepare('SELECT max_requests FROM policy WHERE id=1').get(); const count = db.prepare('SELECT COUNT(*) c FROM requests').get().c;
      if (found || !quota || count < quota.max_requests) throw new Error('RETRY_PREDECESSOR_EVIDENCE_CONFLICT');
    } finally { db.close(); }
  }
  if (recovery) {
    const scopePath = resolve(previousDirectory, 'scope.json'); const database = resolve(previousDirectory, 'sample.sqlite');
    for (const path of [previousDirectory, scopePath, database]) if ((await lstat(path)).isSymbolicLink()) throw new Error('RETRY_PREDECESSOR_EVIDENCE_CONFLICT');
    const bytes = await readFile(scopePath); const scope = JSON.parse(bytes);
    if (createHash('sha256').update(bytes).digest('hex') !== approval.predecessorScopeSha256 || scope.sourceSha256 !== policy.sourceSha256 || scope.id === approval.retryId) throw new Error('RETRY_PREDECESSOR_EVIDENCE_CONFLICT');
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      const row = db.prepare('SELECT data FROM sample WHERE id=1').get(); const evidence = JSON.parse(row.data);
      if (evidence.generation_diagnosis !== 'DNS_LOOKUP_FAILED' || evidence.generation_failure_phase !== 'submit' || evidence.generation_http_status !== null) throw new Error('RETRY_PREDECESSOR_EVIDENCE_CONFLICT');
    } finally { db.close(); }
  }
  return { id: approval.retryId, directory: resolve(home, `sample-attempt-${approval.attemptNo}`), attemptNo: approval.attemptNo };
}
