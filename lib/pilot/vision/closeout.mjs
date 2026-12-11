import { DatabaseSync } from 'node:sqlite';
import { mkdir, lstat, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { inspectPng } from '../../files.mjs';
import { imageLimits } from '../tasks.mjs';
import { summarizeShadow, evaluateShadowGate } from './shadow.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const canonical = (value) => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])) : value;
function fingerprint(value) { return hash(JSON.stringify(canonical(value))); }
function text(value, max, code) { if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(code); }
async function safeDirectory(path) { await mkdir(path, { recursive: true }); const info = await lstat(path); if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('UNSAFE_CALIBRATION_DIRECTORY'); }
async function safeDatabase(path) { try { const info = await lstat(path); if (!info.isFile() || info.isSymbolicLink()) throw new Error('UNSAFE_CALIBRATION_DATABASE'); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
function transaction(db, fn) { db.exec('BEGIN IMMEDIATE'); try { const value = fn(); db.exec('COMMIT'); return value; } catch (error) { db.exec('ROLLBACK'); throw error; } }

export async function readSampleEvidence(sampleDirectory) {
  const files = ['result.json', 'source.png', 'output.png'];
  for (const name of files) { const info = await lstat(resolve(sampleDirectory, name)); if (!info.isFile() || info.isSymbolicLink() || info.size > imageLimits.max_input_bytes) throw new Error('SAMPLE_EVIDENCE_CHANGED'); }
  const result = JSON.parse(await readFile(resolve(sampleDirectory, 'result.json'), 'utf8'));
  if (result.state !== 'reviewed') throw new Error('SAMPLE_NOT_REVIEWED');
  const source = inspectPng(await readFile(resolve(sampleDirectory, 'source.png')), imageLimits);
  const output = inspectPng(await readFile(resolve(sampleDirectory, 'output.png')), imageLimits);
  if (source.sha256 !== result.source_sha256 || output.sha256 !== result.output_sha256) throw new Error('SAMPLE_EVIDENCE_CHANGED');
  text(result.instruction, 4000, 'INSTRUCTION_MISSING');
  return { result, source, output, evidence_sha256: fingerprint({ source: source.sha256, output: output.sha256, instruction: result.instruction, sample: result.sample_id, review: result.review }) };
}

export async function readPendingSample(sampleDirectory) {
  const path = resolve(sampleDirectory, 'sample.sqlite');
  try { await lstat(path); } catch (error) { if (error.code === 'ENOENT') return { state: 'not_run', needs_reconciliation: false }; throw error; }
  await safeDatabase(path); const db = new DatabaseSync(path, { readOnly: true }); db.exec('PRAGMA busy_timeout=5000');
  try {
    const row = db.prepare('SELECT state,data FROM sample WHERE id=1').get();
    if (!row) return { state: 'not_run', needs_reconciliation: false };
    const data = JSON.parse(row.data);
    return { state: row.state, generation_requests: data.generation_requests ?? 0, review_requests: data.review_requests ?? 0, code: /^[A-Z_]+$/.test(data.code ?? '') ? data.code : null, needs_reconciliation: ['generation_unknown', 'review_unknown', 'generating', 'reviewing'].includes(row.state) };
  } finally { db.close(); }
}

export async function recordHumanDecision({ sampleDirectory, decision, actor, reason, evidenceRef, operationId, expectedOutputSha256 }) {
  if (!['approve', 'reject', 'uncertain'].includes(decision)) throw new Error('INVALID_HUMAN_DECISION');
  text(actor, 100, 'ACTOR_REQUIRED'); text(reason, 2000, 'REASON_REQUIRED'); text(evidenceRef, 2000, 'EVIDENCE_REQUIRED'); text(operationId, 100, 'OPERATION_REQUIRED');
  const evidence = await readSampleEvidence(sampleDirectory);
  if (expectedOutputSha256 !== evidence.output.sha256) throw new Error('SAMPLE_EVIDENCE_CHANGED');
  const input = { decision, actor, reason, evidenceRef, operationId, expectedOutputSha256, evidence_sha256: evidence.evidence_sha256 };
  const path = resolve(sampleDirectory, 'human-decisions.sqlite'); await safeDatabase(path); const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS decisions(seq INTEGER PRIMARY KEY AUTOINCREMENT,operation_id TEXT NOT NULL UNIQUE,fingerprint TEXT NOT NULL,data TEXT NOT NULL);');
    return transaction(db, () => {
      const prior = db.prepare('SELECT * FROM decisions WHERE operation_id=?').get(operationId);
      if (prior) { if (prior.fingerprint !== fingerprint(input)) throw new Error('HUMAN_OPERATION_CONFLICT'); return JSON.parse(prior.data); }
      const row = { sample_id: evidence.result.sample_id, decision, actor, reason, evidence_ref: evidenceRef, operation_id: operationId, source_sha256: evidence.source.sha256, output_sha256: evidence.output.sha256, instruction_sha256: hash(evidence.result.instruction), evidence_sha256: evidence.evidence_sha256, training_use_authorized: false, at: new Date().toISOString() };
      db.prepare('INSERT INTO decisions(operation_id,fingerprint,data) VALUES(?,?,?)').run(operationId, fingerprint(input), JSON.stringify(row)); return row;
    });
  } finally { db.close(); }
}
export async function currentHumanDecision(sampleDirectory) {
  const evidence = await readSampleEvidence(sampleDirectory); const path = resolve(sampleDirectory, 'human-decisions.sqlite');
  try { await lstat(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  await safeDatabase(path); const db = new DatabaseSync(path, { readOnly: true }); db.exec('PRAGMA busy_timeout=5000');
  try { const row = db.prepare('SELECT data FROM decisions ORDER BY seq DESC LIMIT 1').get(); if (!row) return null; const value = JSON.parse(row.data); return value.evidence_sha256 === evidence.evidence_sha256 ? value : null; } finally { db.close(); }
}

export async function onceCalibrationStep({ home, policy, step, run }) {
  text(step, 100, 'INVALID_CALIBRATION_STEP'); await safeDirectory(home); const path = resolve(home, 'steps.sqlite'); await safeDatabase(path);
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS policy(id INTEGER PRIMARY KEY CHECK(id=1),fingerprint TEXT NOT NULL); CREATE TABLE IF NOT EXISTS steps(id TEXT PRIMARY KEY,state TEXT NOT NULL,data TEXT NOT NULL);');
    const previous = transaction(db, () => {
      const fp = fingerprint(policy); const p = db.prepare('SELECT fingerprint FROM policy WHERE id=1').get(); if (p && p.fingerprint !== fp) throw new Error('CALIBRATION_POLICY_CHANGED');
      if (!p) db.prepare('INSERT INTO policy VALUES(1,?)').run(fp);
      const old = db.prepare('SELECT state,data FROM steps WHERE id=?').get(step); if (old) return { state: old.state === 'running' ? 'unknown' : old.state, value: JSON.parse(old.data) };
      db.prepare("INSERT INTO steps VALUES(?,'running','null')").run(step); return null;
    });
    if (previous) return previous;
    let value; try { value = await run(); } catch { db.prepare("UPDATE steps SET state='unknown' WHERE id=?").run(step); return { state: 'unknown', value: null }; }
    db.prepare("UPDATE steps SET state='completed',data=? WHERE id=?").run(JSON.stringify(value), step); return { state: 'completed', value };
  } finally { db.close(); }
}

export function evaluateP4Closeout({ records = [], controls = [], requiredCategories = ['漏油', '螺栓松动', '螺栓缺失', '裂纹', '部件形变'], acceptance = 'statistical' } = {}) {
  const human = records.filter((row) => row.provenance === 'human' && row.state === 'reviewed');
  const metrics = summarizeShadow(human); const blockers = [];
  if (requiredCategories.some((category) => !human.some((row) => row.category === category && row.human === 'approve' && row.instructionKnown === true))) blockers.push('CROSS_CATEGORY_HUMAN_REVIEW_MISSING');
  const tested = controls.filter((row) => ['pass', 'fail', 'uncertain'].includes(row.actual));
  const passed = tested.filter((row) => row.expected === row.actual).length;
  if (!tested.some((row) => row.expected === 'fail' && row.actual === 'fail')) blockers.push('NEGATIVE_CONTROL_NOT_PASSED');
  if (!tested.some((row) => row.expected === 'uncertain' && row.actual === 'uncertain')) blockers.push('UNCERTAINTY_CONTROL_NOT_PASSED');
  const qualityGate = evaluateShadowGate({ summary: metrics });
  if (!['statistical', 'engineering_and_human_review'].includes(acceptance)) throw new Error('INVALID_ACCEPTANCE_POLICY');
  if (acceptance === 'statistical' && qualityGate.decision !== 'pass') blockers.push('STATISTICAL_SHADOW_GATE_NOT_PASSED');
  return { complete: blockers.length === 0, acceptance, statistical_quality_verified: qualityGate.decision === 'pass', quality_observation: qualityGate.decision === 'pass' ? 'sufficient_for_configured_gate' : 'deferred_pending_human_labels', engineering_small_sample_ready: !blockers.some((row) => row !== 'STATISTICAL_SHADOW_GATE_NOT_PASSED'), blockers, metrics, controls: { tested: tested.length, passed, provenance: 'controls_not_human_labels' }, quality_gate: qualityGate, batch_permitted: false, auto_approve_permitted: false, training_eligible: false };
}
