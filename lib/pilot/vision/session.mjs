import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { evaluateVisionGate } from './gate.mjs';

export function assertSingleVisionCall({ config, rules, env, confirm }) {
  if (confirm !== true) throw new Error('VISION_CONFIRMATION_REQUIRED');
  const gate = evaluateVisionGate({ config, env }); if (!gate.ok) throw new Error(gate.code);
  if (config.source_upload_authorized !== true) throw new Error('VISION_UPLOAD_NOT_AUTHORIZED');
  if (rules?.approved !== true) throw new Error('RULES_NOT_APPROVED');
  return true;
}

export function assertVisionScope({ config, operation, datasetId, source, rulesVersion }) {
  const scope = config.singleSample;
  if (!scope || operation !== scope.operation || datasetId !== scope.datasetId || source?.id !== scope.sourceId || source?.sha256 !== scope.sourceSha256 || rulesVersion !== scope.rulesVersion) throw new Error('VISION_SCOPE_CONFLICT');
  return true;
}

export class VisionCallLedger {
  #db;
  constructor(path, { budget = null } = {}) {
    this.#db = new DatabaseSync(path); this.budget = budget;
    this.#db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS policy(id INTEGER PRIMARY KEY CHECK(id=1),fingerprint TEXT NOT NULL,max_requests INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY,kind TEXT NOT NULL,state TEXT NOT NULL,created_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS call_metrics(call_id TEXT PRIMARY KEY REFERENCES calls(id),data TEXT NOT NULL);');
  }
  close() { this.#db.close(); }
  reserve(config, kind) {
    if (!['plan', 'review'].includes(kind)) throw new Error('INVALID_VISION_OPERATION');
    if (!Number.isSafeInteger(config.maxRequests) || config.maxRequests < 1 || config.maxRequests > 500) throw new Error('CAP_REQUIRED');
    const fingerprint = createHash('sha256').update(JSON.stringify({ baseUrl: config.baseUrl, model: config.model, maxRequests: config.maxRequests })).digest('hex');
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const policy = this.#db.prepare('SELECT * FROM policy WHERE id=1').get();
      if (policy && policy.fingerprint !== fingerprint) throw new Error('VISION_POLICY_CHANGED');
      if (this.stats().reserved >= config.maxRequests) throw new Error('VISION_REQUEST_CAP');
      this.budget?.reserve(kind);
      if (!policy) this.#db.prepare('INSERT INTO policy VALUES(1,?,?)').run(fingerprint, config.maxRequests);
      const id = randomUUID(); this.#db.prepare("INSERT INTO calls VALUES(?,?,'pending',?)").run(id, kind, Date.now());
      this.#db.exec('COMMIT'); return id;
    } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  finish(id, state) {
    if (!['completed', 'unknown'].includes(state)) throw new Error('INVALID_VISION_STATE');
    const result = this.#db.prepare("UPDATE calls SET state=? WHERE id=? AND state='pending'").run(state, id);
    if (!result.changes) throw new Error('VISION_STATE_CONFLICT');
  }
  stats() { const rows = this.#db.prepare('SELECT state,COUNT(*) c FROM calls GROUP BY state').all(); const count = (name) => rows.find((row) => row.state === name)?.c ?? 0; return { reserved: rows.reduce((sum, row) => sum + row.c, 0), pending: count('pending'), unknown: count('unknown'), completed: count('completed') }; }
  recordMetrics(id, value) {
    const encoded = JSON.stringify(value); const prior = this.#db.prepare('SELECT data FROM call_metrics WHERE call_id=?').get(id);
    if (prior && prior.data !== encoded) throw new Error('VISION_METRICS_CONFLICT');
    this.#db.prepare('INSERT OR IGNORE INTO call_metrics VALUES(?,?)').run(id, encoded);
  }
  rows() { return this.#db.prepare('SELECT c.*,m.data metrics FROM calls c LEFT JOIN call_metrics m ON m.call_id=c.id ORDER BY c.created_at,c.id').all().map((row) => ({ ...row, metrics: row.metrics ? JSON.parse(row.metrics) : null })); }
}

export function limitVisionClient({ ledger, config, kind, client }) {
  let lastMetrics = null;
  return { get lastMetrics() { return lastMetrics; }, async complete(input) {
    const id = ledger.reserve(config, kind); const started = Date.now(); let responseMetrics = null; lastMetrics = null;
    let result;
    try { result = await client.complete({ ...input, onResponse: (value) => { responseMetrics = value; input.onResponse?.(value); } }); }
    catch { ledger.recordMetrics(id, { call_id: id, elapsed_ms: Date.now() - started, usage: null, model: config.model, state: 'unknown' }); ledger.finish(id, 'unknown'); throw new Error('VISION_CALL_UNKNOWN'); }
    lastMetrics = { call_id: id, elapsed_ms: responseMetrics?.elapsed_ms ?? Date.now() - started, usage: responseMetrics?.usage ?? null, model: config.model, state: 'completed' };
    ledger.recordMetrics(id, lastMetrics); ledger.finish(id, 'completed'); return result;
  } };
}
