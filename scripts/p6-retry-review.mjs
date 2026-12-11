import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { root } from './common.mjs';
import { BatchLedger } from '../lib/pilot/batches.mjs';
import { retrySingleReview, singleStatus } from '../lib/pilot/single.mjs';
import { SecureHttpsTransport } from '../lib/pilot/providers/secure-transport.mjs';

const options = {};
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index]; const value = process.argv[index + 1];
  if (!['--batch', '--run', '--confirm'].includes(key) || options[key] || !value) throw new Error('INVALID_ARGUMENT');
  options[key] = value;
}
if (options['--confirm'] !== 'retry-review') throw new Error('CONFIRM_RETRY_REVIEW_REQUIRED');
const batchId = options['--batch']; const runId = options['--run'];
const ledger = new BatchLedger(resolve(root, 'runtime-data/batches', batchId));
try {
  const runHome = resolve(root, 'runtime-data/pilot', runId);
  const status = await singleStatus(runHome);
  const transport = new SecureHttpsTransport({ allowedHosts: status.contract.generation.allowedHosts, timeoutMs: 120000 });
  const value = await retrySingleReview({ home: runHome, transport, env: process.env, operationId: `p6-review-retry-${randomUUID()}`, reason: '中转站无本次审核请求记录；按 P6 规则在审核余量内显式重试一次。', confirm: true, stageBudget: ledger.budgetHook() });
  const ok = value?.reason_code !== 'REVIEW_CALL_FAILED';
  const db = new DatabaseSync(resolve(root, 'runtime-data/batches', batchId, 'batch.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    const rows = db.prepare("SELECT seq,step_id,data,state FROM steps WHERE stage='review' AND state='unknown'").all();
    const target = rows.map((row) => ({ ...row, parsed: JSON.parse(row.data) })).find((row) => row.parsed.runId === runId);
    if (!target) throw new Error('REVIEW_RETRY_STEP_NOT_FOUND');
    const result = ok ? { state: 'completed', code: value.reason_code ?? null } : { state: 'unknown', code: 'REVIEW_CALL_FAILED' };
    db.prepare('UPDATE steps SET state=?,result=? WHERE seq=?').run(ok ? 'completed' : 'unknown', JSON.stringify(result), target.seq);
    db.prepare('INSERT INTO events(kind,data,at) VALUES(?,?,?)').run(ok ? 'step_completed' : 'step_unknown', JSON.stringify({ stepId: target.step_id, code: result.code }), Date.now());
    db.exec('COMMIT');
    console.log(JSON.stringify({ ok, runId, verdict: value.verdict ?? null, reason_code: value.reason_code ?? null, batchStep: target.seq, review: value }, null, 2));
  } catch (error) { db.exec('ROLLBACK'); throw error; } finally { db.close(); }
} finally { ledger.close(); }
