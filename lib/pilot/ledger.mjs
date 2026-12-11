import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { validateTask } from './tasks.mjs';

const json = (value) => JSON.stringify(value);
const hash = (value) => createHash('sha256').update(value).digest('hex');
const canonical = (v) => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v;
const encode = (v) => json(canonical(v));
function integer(v, min, max, error) { if (!Number.isSafeInteger(v) || v < min || v > max) throw new Error(error); }
function text(v, max, error) { if (typeof v !== 'string' || !v.trim() || v.length > max) throw new Error(error); }

export class PilotLedger {
  #db;
  #lease = null;
  constructor(path) {
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    const tables = this.#db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tasks'").get();
    const version = this.#db.prepare('PRAGMA user_version').get().user_version;
    if (tables && ![2, 3, 4, 5, 6].includes(version)) { this.#db.close(); throw new Error('LEGACY_PILOT_DATABASE_USE_NEW_RUN'); }
    this.#db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS run (id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL DEFAULT 'simulation_only' CHECK(mode='simulation_only'), max_requests INTEGER NOT NULL DEFAULT 1000, budget INTEGER NOT NULL DEFAULT 1000000, unit_reserve INTEGER NOT NULL DEFAULT 1, request_count INTEGER NOT NULL DEFAULT 0, reserved INTEGER NOT NULL DEFAULT 0, settled INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0, config_hash TEXT);
      INSERT OR IGNORE INTO run(id) VALUES(1);
      CREATE TABLE IF NOT EXISTS source_groups (id TEXT PRIMARY KEY, split TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_hashes (sha TEXT PRIMARY KEY, group_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id), state TEXT NOT NULL, job TEXT, request_count INTEGER NOT NULL DEFAULT 0, reserved INTEGER NOT NULL DEFAULT 0, settled INTEGER NOT NULL DEFAULT 0, accepted INTEGER NOT NULL DEFAULT 0, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS attempts_state_idx ON attempts(state,task_id);
      CREATE TABLE IF NOT EXISTS artifacts (id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(id), data TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'review_pending', revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS artifacts_status_idx ON artifacts(status,id);
      CREATE TABLE IF NOT EXISTS reviews (id TEXT PRIMARY KEY, artifact_id TEXT NOT NULL REFERENCES artifacts(id), operation_id TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS exports (id TEXT PRIMARY KEY, state TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS export_items (export_id TEXT NOT NULL REFERENCES exports(id), artifact_id TEXT NOT NULL REFERENCES artifacts(id), revision INTEGER NOT NULL, review_id TEXT NOT NULL REFERENCES reviews(id), PRIMARY KEY(export_id,artifact_id));
    `);
    try { this.#migrate(); this.#db.exec('CREATE TABLE IF NOT EXISTS probe_imports(probe_id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id));'); } catch (error) { this.#db.close(); throw error; }
  }
  #migrate() {
    this.#db.exec('PRAGMA foreign_keys=OFF');
    try { this.#tx(() => {
      const version = this.#db.prepare('PRAGMA user_version').get().user_version;
      if (version === 6) return;
      const run = this.#run();
      if (run.owner && run.lease_until > Date.now()) throw new Error('RUN_BUSY_MIGRATION');
      if (version < 4) {
      if (version < 3) {
      this.#db.exec(`
        ALTER TABLE run ADD COLUMN run_uuid TEXT;
        ALTER TABLE run ADD COLUMN fence INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE attempts ADD COLUMN run_uuid TEXT;
        ALTER TABLE attempts ADD COLUMN attempt_no INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE attempts ADD COLUMN idempotency_key TEXT;
        CREATE TABLE sources (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);
      `);
      const runId = randomUUID();
      this.#db.prepare('UPDATE run SET run_uuid=? WHERE id=1').run(runId);
      const find = this.#db.prepare('SELECT fingerprint FROM sources WHERE id=?');
      const put = this.#db.prepare('INSERT OR IGNORE INTO sources VALUES(?,?)');
      const rows = this.#db.prepare('SELECT data FROM tasks').iterate();
      for (const row of rows) {
        const task = JSON.parse(row.data); const fp = this.#sourceFingerprint(task);
        const prior = find.get(task.source_id); if (prior && prior.fingerprint !== fp) throw new Error('SOURCE_CONFLICT_MIGRATION');
        put.run(task.source_id, fp);
      }
      const update = this.#db.prepare('UPDATE attempts SET run_uuid=?,idempotency_key=? WHERE id=?');
      for (const row of this.#db.prepare('SELECT id,request_count FROM attempts').iterate()) {
        // 已经提交的旧尝试保留历史键，避免迁移后按新键重复收费。
        const key = row.request_count > 0 ? `pilot-${row.id}` : `pilot-${hash(`${runId}:${row.id}:1`)}`;
        update.run(runId, key, row.id);
      }
      }
      this.#db.exec(`
        CREATE TABLE attempts_v4 (id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES tasks(id),state TEXT NOT NULL,job TEXT,request_count INTEGER NOT NULL DEFAULT 0,reserved INTEGER NOT NULL DEFAULT 0,settled INTEGER NOT NULL DEFAULT 0,accepted INTEGER NOT NULL DEFAULT 0,error TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,run_uuid TEXT NOT NULL,attempt_no INTEGER NOT NULL,idempotency_key TEXT NOT NULL,instruction TEXT NOT NULL,UNIQUE(run_uuid,task_id,attempt_no),UNIQUE(idempotency_key));
        INSERT INTO attempts_v4 SELECT a.id,a.task_id,a.state,a.job,a.request_count,a.reserved,a.settled,a.accepted,a.error,a.created_at,a.updated_at,a.run_uuid,a.attempt_no,a.idempotency_key,json_extract(t.data,'$.instruction') FROM attempts a JOIN tasks t ON t.id=a.task_id;
        DROP TABLE attempts;
        ALTER TABLE attempts_v4 RENAME TO attempts;
        CREATE INDEX attempts_state_idx ON attempts(state,task_id);
        CREATE TABLE lifecycle_operations (operation_id TEXT PRIMARY KEY,kind TEXT NOT NULL,fingerprint TEXT NOT NULL,input TEXT NOT NULL,result TEXT NOT NULL,created_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS billing (currency TEXT NOT NULL, price_micros INTEGER NOT NULL, price_source TEXT NOT NULL, settlement TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS costs (operation_id TEXT PRIMARY KEY,attempt_id TEXT NOT NULL REFERENCES attempts(id),actual_micros INTEGER NOT NULL,currency TEXT NOT NULL,evidence_ref TEXT NOT NULL,data TEXT NOT NULL,created_at INTEGER NOT NULL);
        PRAGMA user_version=4;
      `);
      }
      this.#db.exec(`CREATE TABLE IF NOT EXISTS billing (currency TEXT NOT NULL, price_micros INTEGER NOT NULL, price_source TEXT NOT NULL, settlement TEXT NOT NULL); CREATE TABLE IF NOT EXISTS costs (operation_id TEXT PRIMARY KEY,attempt_id TEXT NOT NULL REFERENCES attempts(id),actual_micros INTEGER NOT NULL,currency TEXT NOT NULL,evidence_ref TEXT NOT NULL,data TEXT NOT NULL,created_at INTEGER NOT NULL);`);
      if (version < 6) this.#db.exec(`
        CREATE TABLE run_v6 (id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL DEFAULT 'simulation_only' CHECK(mode IN ('simulation_only','production')), max_requests INTEGER NOT NULL DEFAULT 1000, budget INTEGER NOT NULL DEFAULT 1000000, unit_reserve INTEGER NOT NULL DEFAULT 1, request_count INTEGER NOT NULL DEFAULT 0, reserved INTEGER NOT NULL DEFAULT 0, settled INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0, config_hash TEXT, run_uuid TEXT, fence INTEGER NOT NULL DEFAULT 0);
        INSERT INTO run_v6 SELECT id,mode,max_requests,budget,unit_reserve,request_count,reserved,settled,paused,owner,lease_until,config_hash,run_uuid,fence FROM run;
        DROP TABLE run;
        ALTER TABLE run_v6 RENAME TO run;
      `);
      this.#db.exec('PRAGMA user_version=6;');
      if (this.#db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('MIGRATION_FOREIGN_KEY_CONFLICT');
    }); } finally { this.#db.exec('PRAGMA foreign_keys=ON'); }
  }
  #sourceFingerprint(task) { return hash(encode({ sha: task.source_sha256, path: task.source_path, group: task.source_group_id, split: task.split })); }
  #assertLease(lease = null, now = Date.now()) {
    const run = this.#run(); const token = lease;
    if (token) {
      if (typeof token !== 'object' || run.owner !== token.owner || run.fence !== token.fence || run.lease_until <= now) throw new Error('LEASE_LOST');
    } else if (run.owner) throw new Error('LEASE_REQUIRED');
    return token;
  }
  close() { this.#db.close(); }
  #tx(fn) { this.#db.exec('BEGIN IMMEDIATE'); try { const v = fn(); this.#db.exec('COMMIT'); return v; } catch (e) { this.#db.exec('ROLLBACK'); throw e; } }
  #run() { return this.#db.prepare('SELECT * FROM run WHERE id=1').get(); }
  configure({ maxRequests, budgetMicros = 1000000, unitReserveMicros = 1, profile = 'fixture-v1' }) {
    integer(maxRequests, 1, 1000000, 'INVALID_REQUEST_LIMIT'); integer(budgetMicros, 1, Number.MAX_SAFE_INTEGER, 'INVALID_BUDGET'); integer(unitReserveMicros, 1, budgetMicros, 'INVALID_UNIT_RESERVE');
    const fingerprint = hash(encode({ maxRequests, budgetMicros, unitReserveMicros, profile }));
    return this.#tx(() => {
      const r = this.#run();
      if (r.config_hash === fingerprint) return;
      if (r.owner && r.lease_until > Date.now()) throw new Error('RUN_BUSY');
      if (r.config_hash && r.config_hash !== fingerprint) throw new Error('CONFIG_CHANGED_USE_NEW_RUN');
      this.#db.prepare('UPDATE run SET max_requests=?,budget=?,unit_reserve=?,config_hash=? WHERE id=1').run(maxRequests, budgetMicros, unitReserveMicros, fingerprint);
    });
  }
  setMode(mode) {
    if (!['simulation_only', 'production'].includes(mode)) throw new Error('INVALID_MODE');
    return this.#tx(() => {
      const run = this.#run();
      if (run.mode === mode) return run.mode;
      if (run.mode !== 'simulation_only' || run.request_count || this.#db.prepare('SELECT COUNT(*) c FROM attempts').get().c) throw new Error('MODE_LOCKED');
      if (run.owner && run.lease_until > Date.now()) throw new Error('RUN_BUSY');
      this.#db.prepare('UPDATE run SET mode=? WHERE id=1').run(mode);
      return mode;
    });
  }
  mode() { return this.#run().mode; }
  configureBilling({ currency, priceMicros, priceSource, settlement = 'evidence_required' } = {}) {
    text(currency, 8, 'INVALID_CURRENCY'); integer(priceMicros, 0, Number.MAX_SAFE_INTEGER, 'INVALID_PRICE'); text(priceSource, 200, 'PRICE_SOURCE_REQUIRED');
    if (settlement !== 'evidence_required') throw new Error('INVALID_SETTLEMENT_POLICY');
    if (!/^[A-Z]{3}$/.test(currency)) throw new Error('INVALID_CURRENCY');
    return this.#tx(() => {
      const prior = this.#db.prepare('SELECT * FROM billing').get();
      if (prior && (prior.currency !== currency || prior.price_micros !== priceMicros || prior.price_source !== priceSource || prior.settlement !== settlement)) throw new Error('BILLING_CONFIG_CHANGED');
      if (prior) return;
      const run = this.#run(); if (run.owner && run.lease_until > Date.now()) throw new Error('RUN_BUSY');
      if (run.request_count) throw new Error('BILLING_REQUIRES_NEW_RUN');
      if (priceMicros > run.unit_reserve) throw new Error('PRICE_EXCEEDS_RESERVATION');
      this.#db.prepare('INSERT INTO billing VALUES(?,?,?,?)').run(currency, priceMicros, priceSource, settlement);
    });
  }
  recordCost({ attemptId, actualMicros, currency, evidenceRef, operationId }) {
    text(evidenceRef, 2000, 'EVIDENCE_REQUIRED'); text(operationId, 100, 'OPERATION_REQUIRED'); integer(actualMicros, 0, Number.MAX_SAFE_INTEGER, 'INVALID_COST');
    const fingerprint = hash(encode({ attemptId, actualMicros, currency, evidenceRef }));
    return this.#tx(() => {
      const prior = this.#db.prepare('SELECT fingerprint,result FROM lifecycle_operations WHERE operation_id=?').get(operationId); if (prior) { if (prior.fingerprint !== fingerprint) throw new Error('OPERATION_CONFLICT'); return JSON.parse(prior.result); }
      const run = this.#run(); if (run.owner && run.lease_until > Date.now()) throw new Error('RUN_BUSY');
      const billing = this.#db.prepare('SELECT * FROM billing').get(); if (!billing || billing.currency !== currency) throw new Error('CURRENCY_CONFLICT');
      const attempt = this.getAttempt(attemptId); if (attempt.state === 'unknown') throw new Error('ACCEPTANCE_UNRESOLVED');
      if (!attempt.accepted || !['stored', 'failed'].includes(attempt.state)) throw new Error('COST_NOT_FINAL');
      if (!attempt.reserved_micros || actualMicros > attempt.reserved_micros) throw new Error('SETTLE_EXCEEDS_RESERVATION');
      const result = { operation_id: operationId, attempt_id: attemptId, actual_micros: actualMicros, currency, evidence_ref: evidenceRef, mode: 'simulation_only', training_eligible: false };
      this.#db.prepare('INSERT INTO costs VALUES(?,?,?,?,?,?,?)').run(operationId, attemptId, actualMicros, currency, evidenceRef, json(result), Date.now());
      this.#db.prepare('UPDATE attempts SET reserved=0,settled=settled+?,updated_at=? WHERE id=?').run(actualMicros, Date.now(), attemptId); this.#db.prepare('UPDATE run SET reserved=reserved-?,settled=settled+? WHERE id=1').run(attempt.reserved_micros, actualMicros);
      this.#db.prepare('INSERT INTO lifecycle_operations VALUES(?,?,?,?,?,?)').run(operationId, 'cost', fingerprint, encode({ attemptId, actualMicros, currency, evidenceRef }), json(result), Date.now()); return result;
    });
  }
  register(tasks) {
    if (!Array.isArray(tasks) || !tasks.length) throw new Error('NO_TASKS');
    return this.#tx(() => {
      const run = this.#run();
      if (run.owner && run.lease_until > Date.now()) throw new Error('RUN_BUSY');
      let inserted = 0;
      const existing = this.#db.prepare('SELECT fingerprint FROM tasks WHERE id=?');
      const insert = this.#db.prepare('INSERT INTO tasks VALUES(?,?,?,?)');
      const findGroup = this.#db.prepare('SELECT split FROM source_groups WHERE id=?');
      const addGroup = this.#db.prepare('INSERT OR IGNORE INTO source_groups VALUES(?,?)');
      const findSource = this.#db.prepare('SELECT fingerprint FROM sources WHERE id=?');
      const addSource = this.#db.prepare('INSERT OR IGNORE INTO sources VALUES(?,?)');
      const findHash = this.#db.prepare('SELECT group_id FROM source_hashes WHERE sha=?');
      const addHash = this.#db.prepare('INSERT OR IGNORE INTO source_hashes VALUES(?,?)');
      for (const task of tasks) {
        validateTask(task); const data = encode(task); const fingerprint = hash(data);
        const prior = existing.get(task.task_id);
        if (prior) { if (prior.fingerprint !== fingerprint) throw new Error('TASK_CONFLICT'); continue; }
        const sourceFingerprint = this.#sourceFingerprint(task);
        const source = findSource.get(task.source_id);
        if (source && source.fingerprint !== sourceFingerprint) throw new Error('SOURCE_CONFLICT');
        addSource.run(task.source_id, sourceFingerprint);
        const group = findGroup.get(task.source_group_id);
        const known = findHash.get(task.source_sha256);
        if ((group && group.split !== task.split) || (known && known.group_id !== task.source_group_id)) throw new Error('SOURCE_CONFLICT');
        addGroup.run(task.source_group_id, task.split); addHash.run(task.source_sha256, task.source_group_id);
        insert.run(task.task_id, fingerprint, data, Date.now()); inserted++;
      }
      return inserted;
    });
  }
  task(id) { const r = this.#db.prepare('SELECT data FROM tasks WHERE id=?').get(id); if (!r) throw new Error('TASK_NOT_FOUND'); return JSON.parse(r.data); }
  pageTasks({ cursor = '', limit = 50 } = {}) {
    integer(limit, 1, 500, 'INVALID_PAGE_LIMIT');
    const rows = this.#db.prepare('SELECT t.id,t.data,a.id attempt_id,a.state FROM tasks t LEFT JOIN attempts a ON a.id=(SELECT id FROM attempts WHERE task_id=t.id ORDER BY attempt_no DESC LIMIT 1) WHERE t.id>? ORDER BY t.id LIMIT ?').all(cursor, limit);
    return { items: rows.map((r) => ({ ...JSON.parse(r.data), attempt_id: r.attempt_id, state: r.state ?? 'queued' })), nextCursor: rows.length === limit ? rows.at(-1).id : null };
  }
  listTasks() { if (this.stats().tasks > 1000) throw new Error('USE_PAGINATION'); return this.pageTasks({ limit: 500 }).items; }
  createAttempt(task, lease = null) {
    return this.#tx(() => {
      this.#assertLease(lease);
      const prior = this.#db.prepare('SELECT id FROM attempts WHERE task_id=? ORDER BY attempt_no DESC LIMIT 1').get(task.task_id);
      if (prior) return this.getAttempt(prior.id);
      const id = `attempt-${task.task_id}`;
      const runId = this.#run().run_uuid;
      const key = `pilot-${hash(`${runId}:${task.task_id}:1`)}`;
      this.#db.prepare("INSERT INTO attempts(id,task_id,state,created_at,updated_at,run_uuid,attempt_no,idempotency_key,instruction) VALUES(?,?,'queued',?,?,?,1,?,?)").run(id, task.task_id, Date.now(), Date.now(), runId, key, this.task(task.task_id).instruction);
      return this.getAttempt(id);
    });
  }
  getAttempt(id) {
    const r = this.#db.prepare('SELECT * FROM attempts WHERE id=?').get(id); if (!r) throw new Error('ATTEMPT_NOT_FOUND');
    return { attempt_id: r.id, task_id: r.task_id, run_id: r.run_uuid, attempt_no: r.attempt_no, instruction: r.instruction, idempotencyKey: r.idempotency_key, state: r.state, job: r.job ? JSON.parse(r.job) : null, request_count: r.request_count, reserved_micros: r.reserved, accepted: Boolean(r.accepted), error: r.error, created_at: r.created_at, mode: this.#run().mode, training_eligible: false };
  }
  pageAttempts({ taskId = '', state = '', cursor = '', limit = 50 } = {}) {
    integer(limit, 1, 200, 'INVALID_PAGE_LIMIT');
    const rows = this.#db.prepare("SELECT id FROM attempts WHERE id>? AND (?='' OR task_id=?) AND (?='' OR state=?) ORDER BY id LIMIT ?").all(cursor, taskId, taskId, state, state, limit);
    return { items: rows.map((r) => this.getAttempt(r.id)), nextCursor: rows.length === limit ? rows.at(-1).id : null };
  }
  #manualOperation(kind, input, fn) {
    text(input.actor, 100, 'ACTOR_REQUIRED'); text(input.reason, 2000, 'REASON_REQUIRED'); text(input.operationId, 100, 'OPERATION_REQUIRED');
    const fingerprint = hash(encode({ kind, input }));
    return this.#tx(() => {
      const prior = this.#db.prepare('SELECT fingerprint,result FROM lifecycle_operations WHERE operation_id=?').get(input.operationId);
      if (prior) { if (prior.fingerprint !== fingerprint) throw new Error('OPERATION_CONFLICT'); return JSON.parse(prior.result); }
      const run = this.#run(); if (run.owner && run.lease_until > Date.now()) throw new Error('RUN_BUSY');
      const result = fn();
      this.#db.prepare('INSERT INTO lifecycle_operations VALUES(?,?,?,?,?,?)').run(input.operationId, kind, fingerprint, encode(input), json(result), Date.now());
      return result;
    });
  }
  reconcile(input) {
    return this.#manualOperation('reconcile', input, () => {
      text(input.evidenceRef, 2000, 'EVIDENCE_REQUIRED');
      if (!['accepted', 'not_accepted', 'unknown'].includes(input.conclusion)) throw new Error('INVALID_CONCLUSION');
      const a = this.getAttempt(input.attemptId);
      if (input.expectedState !== 'unknown' || a.state !== 'unknown') throw new Error('REVISION_CONFLICT');
      if (input.conclusion === 'accepted') {
        const job = input.providerJob;
        if (!job || Object.keys(job).sort().join(',') !== 'attemptId,idempotencyKey,providerJobId,status' || job.providerJobId !== `fake-${a.attempt_id}` || job.attemptId !== a.attempt_id || job.idempotencyKey !== a.idempotencyKey || job.status !== 'completed') throw new Error('INVALID_FAKE_JOB');
        this.#db.prepare("UPDATE attempts SET state='submitted',job=?,accepted=1,error=NULL,updated_at=? WHERE id=?").run(json(job), Date.now(), a.attempt_id);
      } else if (input.conclusion === 'not_accepted') {
        this.#db.prepare('UPDATE run SET reserved=reserved-? WHERE id=1').run(a.reserved_micros);
        this.#db.prepare("UPDATE attempts SET state='failed',reserved=0,error='RECONCILED_NOT_ACCEPTED',updated_at=? WHERE id=?").run(Date.now(), a.attempt_id);
      }
      return this.getAttempt(a.attempt_id);
    });
  }
  pageReconciliations({ cursor = '', limit = 50 } = {}) {
    integer(limit, 1, 200, 'INVALID_PAGE_LIMIT');
    const rows = this.#db.prepare("SELECT * FROM lifecycle_operations WHERE kind='reconcile' AND operation_id>? ORDER BY operation_id LIMIT ?").all(cursor, limit);
    return { items: rows.map((r) => ({ ...JSON.parse(r.input), result: JSON.parse(r.result), at: r.created_at })), nextCursor: rows.length === limit ? rows.at(-1).operation_id : null };
  }
  redo(input) {
    return this.#manualOperation('redo', input, () => {
      text(input.instruction, 4000, 'INVALID_INSTRUCTION');
      const task = this.task(input.taskId);
      const prior = this.#db.prepare('SELECT id FROM attempts WHERE task_id=? ORDER BY attempt_no DESC LIMIT 1').get(task.task_id);
      if (!prior) throw new Error('ATTEMPT_NOT_FOUND');
      const a = this.getAttempt(prior.id);
      if (!['stored', 'failed'].includes(a.state)) throw new Error('LIVE_ATTEMPT_EXISTS');
      if (a.reserved_micros) throw new Error('UNSETTLED_ATTEMPT');
      if (a.state === 'stored' && this.artifact(`artifact-${a.attempt_id}`).status !== 'redo_requested') throw new Error('REDO_REVIEW_REQUIRED');
      const number = a.attempt_no + 1; const id = `retry-${hash(`${a.run_id}:${task.task_id}:${number}`)}`;
      const key = `pilot-${hash(`${a.run_id}:${task.task_id}:${number}`)}`;
      this.#db.prepare("INSERT INTO attempts(id,task_id,state,created_at,updated_at,run_uuid,attempt_no,idempotency_key,instruction) VALUES(?,?,'queued',?,?,?,?,?,?)").run(id, task.task_id, Date.now(), Date.now(), a.run_id, number, key, input.instruction);
      return this.getAttempt(id);
    });
  }
  prepareProbeImport(taskId, proof, lease) {
    const fingerprint = hash(encode(proof));
    return this.#tx(() => {
      this.#assertLease(lease);
      if (this.mode() !== 'production') throw new Error('MODE_MISMATCH');
      const task = this.task(taskId);
      if (task.simulation_fixture !== false || task.instruction !== proof.instruction || task.source_sha256 !== proof.source_sha256 || !/^[a-f0-9]{64}$/.test(proof.output_sha256)) throw new Error('INVALID_PROBE_PROVENANCE');
      text(proof.probe_id, 200, 'INVALID_PROBE_PROVENANCE'); text(proof.model, 200, 'INVALID_PROBE_PROVENANCE');
      const prior = this.#db.prepare('SELECT * FROM probe_imports WHERE probe_id=?').get(proof.probe_id);
      if (prior) {
        if (prior.fingerprint !== fingerprint || prior.task_id !== taskId) throw new Error('PROBE_IMPORT_CONFLICT');
        return this.getAttempt(`attempt-${taskId}`);
      }
      const run = this.#run();
      if (run.request_count >= run.max_requests || run.unit_reserve > run.budget - run.settled - run.reserved) throw new Error('REQUEST_LIMIT');
      const id = `attempt-${taskId}`; const key = `probe-${hash(`${run.run_uuid}:${proof.probe_id}`)}`;
      const job = { providerJobId: proof.probe_id, attemptId: id, idempotencyKey: key, status: 'completed', model: proof.model, provenance: { kind: 'production_probe', ...proof } };
      this.#db.prepare("INSERT INTO attempts(id,task_id,state,job,request_count,reserved,accepted,created_at,updated_at,run_uuid,attempt_no,idempotency_key,instruction) VALUES(?,?,'generated',?,1,?,1,?,?,?,1,?,?)").run(id, taskId, json(job), run.unit_reserve, Date.now(), Date.now(), run.run_uuid, key, proof.instruction);
      this.#db.prepare('UPDATE run SET request_count=request_count+1,reserved=reserved+? WHERE id=1').run(run.unit_reserve);
      this.#db.prepare('INSERT INTO probe_imports VALUES(?,?,?)').run(proof.probe_id, fingerprint, taskId);
      return this.getAttempt(id);
    });
  }
  reserveSubmission(id, owner = null, maxConcurrency = 16) {
    return this.#tx(() => {
      const r = this.#run();
      this.#assertLease(owner);
      if (r.mode !== 'simulation_only') throw new Error('PRODUCTION_SUBMISSION_DISABLED');
      if (r.paused) throw new Error('RUN_PAUSED');
      const a = this.getAttempt(id); if (a.state !== 'queued') throw new Error('INVALID_STATE');
      if (r.request_count >= r.max_requests) throw new Error('REQUEST_LIMIT');
      const chargeRisk = this.#db.prepare("SELECT COUNT(*) c FROM attempts WHERE state IN ('submitting','submitted','running','unknown')").get().c;
      if (chargeRisk >= maxConcurrency) throw new Error('CONCURRENCY_LIMIT');
      if (r.unit_reserve > r.budget - r.settled - r.reserved) throw new Error('BUDGET_EXCEEDED');
      this.#db.prepare("UPDATE attempts SET state='submitting',request_count=request_count+1,reserved=?,updated_at=? WHERE id=?").run(r.unit_reserve, Date.now(), id);
      this.#db.prepare('UPDATE run SET request_count=request_count+1,reserved=reserved+? WHERE id=1').run(r.unit_reserve);
      return this.getAttempt(id);
    });
  }
  updateAttempt(id, { state, job = null, error = null, accepted = false }, lease = null) {
    const transitions = { queued: ['submitting', 'failed'], submitting: ['submitted', 'unknown', 'failed'], submitted: ['generated', 'unknown', 'failed'], generated: ['generated', 'failed'], unknown: [], failed: [], stored: [] };
    return this.#tx(() => {
      this.#assertLease(lease);
      const a = this.getAttempt(id);
      if (!transitions[a.state]?.includes(state)) throw new Error('INVALID_STATE');
      this.#db.prepare('UPDATE attempts SET state=?,job=COALESCE(?,job),accepted=MAX(accepted,?),error=?,updated_at=? WHERE id=?').run(state, job ? json(job) : null, accepted ? 1 : 0, error, Date.now(), id);
      return this.getAttempt(id);
    });
  }
  notAccepted(id, error, lease = null) {
    return this.#tx(() => {
      this.#assertLease(lease);
      const a = this.getAttempt(id); if (a.state !== 'submitting') throw new Error('INVALID_STATE');
      this.#db.prepare('UPDATE run SET reserved=reserved-? WHERE id=1').run(a.reserved_micros);
      this.#db.prepare("UPDATE attempts SET state='failed',reserved=0,error=?,updated_at=? WHERE id=?").run(error, Date.now(), id);
    });
  }
  addArtifact(id, artifact, lease = null, { settle = true } = {}) {
    return this.#tx(() => {
      this.#assertLease(lease);
      const a = this.getAttempt(id);
      if (this.mode() === 'production') {
        const proof = a.job?.provenance;
        const imported = proof && this.#db.prepare('SELECT task_id,fingerprint FROM probe_imports WHERE probe_id=?').get(proof.probe_id);
        const { kind, ...binding } = proof ?? {};
        if (kind !== 'production_probe' || !imported || imported.task_id !== a.task_id || imported.fingerprint !== hash(encode(binding)) || proof.source_sha256 !== this.task(a.task_id).source_sha256 || proof.output_sha256 !== artifact.sha256 || proof.instruction !== a.instruction || a.job.model !== proof.model) throw new Error('INVALID_PROBE_PROVENANCE');
      } else if (a.job?.provenance?.kind === 'production_probe') throw new Error('MODE_MISMATCH');
      if (a.state === 'stored') {
        const existing = this.artifact(`artifact-${id}`);
        for (const key of ['sha256', 'path', 'width', 'height', 'bytes', 'format']) if (existing[key] !== artifact[key]) throw new Error('ARTIFACT_CONFLICT');
        return existing;
      }
      if (a.state !== 'generated') throw new Error('INVALID_STATE');
      if (!/^[a-f0-9]{64}$/.test(artifact.sha256) || artifact.path !== `outputs/${id}.png`) throw new Error('INVALID_ARTIFACT');
      const task = this.task(a.task_id);
      const value = { artifact_id: `artifact-${id}`, attempt_id: id, task_id: a.task_id, source_id: task.source_id, instruction: a.instruction, preserve_attributes: task.preserve_attributes, scenario_id: task.scenario_id, ...artifact, mode: this.#run().mode, training_eligible: false };
      this.#db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?,?)').run(value.artifact_id, id, json(value), 'review_pending', 1, Date.now());
      const charge = settle && !this.#db.prepare('SELECT 1 FROM billing LIMIT 1').get() ? a.reserved_micros : 0;
      this.#db.prepare("UPDATE attempts SET state='stored',reserved=reserved-?,settled=settled+?,error=NULL,updated_at=? WHERE id=?").run(charge, charge, Date.now(), id);
      this.#db.prepare('UPDATE run SET reserved=reserved-?,settled=settled+? WHERE id=1').run(charge, charge);
      return value;
    });
  }
  acquireRun(owner, { now = Date.now(), leaseMs = 60000 } = {}) {
    return this.#tx(() => {
      const r = this.#run(); if (r.owner && r.lease_until > now) throw new Error('RUN_BUSY');
      this.#db.prepare("UPDATE attempts SET state='unknown',error='INTERRUPTED_SUBMISSION' WHERE state='submitting'").run();
      this.#db.prepare('UPDATE run SET owner=?,lease_until=?,fence=fence+1 WHERE id=1').run(owner, now + leaseMs);
      this.#lease = { owner, fence: this.#run().fence };
      return { ...this.#lease };
    });
  }
  heartbeat(lease, { now = Date.now(), leaseMs = 60000 } = {}) {
    const token = typeof lease === 'string' && this.#lease?.owner === lease ? this.#lease : lease;
    if (!token || typeof token !== 'object') throw new Error('LEASE_LOST');
    const result = this.#db.prepare('UPDATE run SET lease_until=? WHERE id=1 AND owner=? AND fence=? AND lease_until>?').run(now + leaseMs, token.owner, token.fence, now);
    if (!result.changes) throw new Error('LEASE_LOST');
  }
  assertRun(lease) { this.#assertLease(lease); }
  releaseRun(lease) {
    const token = typeof lease === 'string' && this.#lease?.owner === lease ? this.#lease : lease;
    if (!token || typeof token !== 'object') throw new Error('LEASE_LOST');
    const result = this.#db.prepare('UPDATE run SET owner=NULL,lease_until=0 WHERE id=1 AND owner=? AND fence=?').run(token.owner, token.fence);
    if (!result.changes) throw new Error('LEASE_LOST');
    if (this.#lease?.owner === token.owner && this.#lease?.fence === token.fence) this.#lease = null;
  }
  setPaused(value) { this.#db.prepare('UPDATE run SET paused=? WHERE id=1').run(value ? 1 : 0); }
  isPaused() { return Boolean(this.#run().paused); }
  artifact(id) { const r = this.#db.prepare('SELECT * FROM artifacts WHERE id=?').get(id); if (!r) throw new Error('ARTIFACT_NOT_FOUND'); const value = JSON.parse(r.data); const a = this.getAttempt(value.attempt_id); const latest = this.#db.prepare('SELECT MAX(attempt_no) n FROM attempts WHERE task_id=?').get(value.task_id).n; return { ...value, status: r.status, revision: r.revision, attempt_no: a.attempt_no, superseded: a.attempt_no !== latest }; }
  pageArtifacts({ cursor = '', limit = 50, status = '' } = {}) {
    integer(limit, 1, 200, 'INVALID_PAGE_LIMIT');
    const rows = this.#db.prepare('SELECT id FROM artifacts WHERE id>? AND (?=\'\' OR status=?) ORDER BY id LIMIT ?').all(cursor, status, status, limit);
    return { items: rows.map((r) => this.artifact(r.id)), nextCursor: rows.length === limit ? rows.at(-1).id : null };
  }
  review({ artifactId, revision, decision, actor, reason, operationId }) {
    text(actor, 100, 'ACTOR_REQUIRED'); text(reason, 2000, 'REASON_REQUIRED'); text(operationId, 100, 'OPERATION_REQUIRED');
    if (!['approve', 'reject', 'defer', 'redo', 'revoke'].includes(decision)) throw new Error('INVALID_DECISION');
    const fingerprint = hash(encode({ artifactId, revision, decision, actor, reason }));
    return this.#tx(() => {
      const prior = this.#db.prepare('SELECT data,fingerprint FROM reviews WHERE operation_id=?').get(operationId);
      if (prior) { if (prior.fingerprint !== fingerprint) throw new Error('OPERATION_CONFLICT'); return JSON.parse(prior.data); }
      const row = this.artifact(artifactId); if (row.revision !== revision) throw new Error('REVISION_CONFLICT');
      const latest = this.#db.prepare('SELECT id FROM attempts WHERE task_id=? ORDER BY attempt_no DESC LIMIT 1').get(row.task_id);
      if (decision === 'approve' && latest.id !== row.attempt_id) throw new Error('SUPERSEDED_ARTIFACT');
      const review = { review_id: randomUUID(), artifact_id: artifactId, decision, actor, reason, revision: revision + 1, mode: this.mode(), training_eligible: false, at: new Date().toISOString() };
      this.#db.prepare('INSERT INTO reviews VALUES(?,?,?,?,?,?)').run(review.review_id, artifactId, operationId, fingerprint, json(review), Date.now());
      this.#db.prepare('UPDATE artifacts SET status=?,revision=? WHERE id=?').run({ approve: 'approved', reject: 'rejected', defer: 'deferred', redo: 'redo_requested', revoke: 'revoked' }[decision], review.revision, artifactId);
      this.#db.prepare("UPDATE exports SET state='revoked' WHERE id IN (SELECT export_id FROM export_items WHERE artifact_id=?)").run(artifactId);
      return review;
    });
  }
  freezeExport(id, options = {}) {
    return this.#tx(() => {
      this.#db.prepare('INSERT INTO exports VALUES(?,?,?,?)').run(id, 'frozen', json(options), Date.now());
      this.#db.prepare(`INSERT INTO export_items SELECT ?,a.id,a.revision,r.id FROM artifacts a JOIN reviews r ON r.artifact_id=a.id AND json_extract(r.data,'$.revision')=a.revision AND json_extract(r.data,'$.decision')='approve' WHERE a.status='approved'`).run(id);
      return this.exportInfo(id);
    });
  }
  exportInfo(id) { const r = this.#db.prepare('SELECT * FROM exports WHERE id=?').get(id); if (!r) throw new Error('EXPORT_NOT_FOUND'); return { ...JSON.parse(r.data), export_id: id, state: r.state, count: this.#db.prepare('SELECT COUNT(*) c FROM export_items WHERE export_id=?').get(id).c }; }
  reviewRecord(id) { const r = this.#db.prepare('SELECT data FROM reviews WHERE id=?').get(id); if (!r) throw new Error('REVIEW_NOT_FOUND'); return JSON.parse(r.data); }
  latestReview(artifactId) { const r = this.#db.prepare('SELECT data FROM reviews WHERE artifact_id=? ORDER BY created_at DESC LIMIT 1').get(artifactId); return r ? JSON.parse(r.data) : null; }
  failExport(id) { this.#db.prepare("UPDATE exports SET state='failed' WHERE id=? AND state!='revoked'").run(id); }
  assertExportCurrent(id) {
    const info = this.exportInfo(id);
    if (info.state === 'revoked') throw new Error('EXPORT_REVOKED');
    const stale = this.#db.prepare("SELECT 1 FROM export_items i JOIN artifacts a ON a.id=i.artifact_id WHERE i.export_id=? AND (a.revision!=i.revision OR a.status!='approved') LIMIT 1").get(id);
    if (stale) throw new Error('EXPORT_REVOKED');
    return info;
  }
  advanceExport(id, state, data = null) {
    return this.#tx(() => {
      const info = this.assertExportCurrent(id);
      const allowed = { frozen: ['exporting'], exporting: ['exporting', 'publishing'], publishing: ['exporting', 'publishing'], failed: ['exporting'] };
      if (!allowed[info.state]?.includes(state)) throw new Error('INVALID_EXPORT_STATE');
      this.#db.prepare('UPDATE exports SET state=?,data=? WHERE id=?').run(state, json({ ...info, ...data }), id);
    });
  }
  pageExports({ cursor = '', limit = 50 } = {}) { integer(limit, 1, 200, 'INVALID_PAGE_LIMIT'); return this.#db.prepare('SELECT id FROM exports WHERE id>? ORDER BY id LIMIT ?').all(cursor, limit).map((r) => this.exportInfo(r.id)); }
  exportPage(id, cursor = '', limit = 100) { integer(limit, 1, 200, 'INVALID_PAGE_LIMIT'); return this.#db.prepare('SELECT artifact_id,revision,review_id FROM export_items WHERE export_id=? AND artifact_id>? ORDER BY artifact_id LIMIT ?').all(id, cursor, limit); }
  completeExport(id, data) {
    return this.#tx(() => {
      const info = this.exportInfo(id); if (info.state !== 'publishing') throw new Error('EXPORT_REVOKED');
      const stale = this.#db.prepare('SELECT 1 FROM export_items i JOIN artifacts a ON a.id=i.artifact_id WHERE i.export_id=? AND (a.revision!=i.revision OR a.status!=\'approved\') LIMIT 1').get(id);
      if (stale) throw new Error('EXPORT_REVOKED');
      this.#db.prepare("UPDATE exports SET state='completed',data=? WHERE id=?").run(json(data), id);
    });
  }
  stats() {
    const count = (table, where = '') => this.#db.prepare(`SELECT COUNT(*) c FROM ${table} ${where}`).get().c;
    const r = this.#run();
    return { mode: r.mode, tasks: count('tasks'), attempts: count('attempts'), artifacts: count('artifacts'), stored: count('attempts', "WHERE state='stored'"), generated: count('attempts', "WHERE state='generated'"), unknown: count('attempts', "WHERE state='unknown'"), failed: count('attempts', "WHERE state='failed'"), approved: count('artifacts', "WHERE status='approved'"), pendingReview: count('artifacts', "WHERE status='review_pending'"), providerAccepted: count('attempts', 'WHERE accepted=1'), reservedRequests: r.request_count, requestCount: r.request_count, maxRequests: r.max_requests, reservedMicros: r.reserved, settledMicros: r.settled, budgetMicros: r.budget, budgetUnit: r.mode === 'production' ? 'request_tokens_not_currency' : 'simulation_units', actualCostMicros: null, currency: null, paused: Boolean(r.paused), running: Boolean(r.owner && r.lease_until > Date.now()), trainingEligible: false };
  }
  getRows() {
    if (this.stats().tasks > 1000) throw new Error('USE_PAGINATION');
    const artifacts = this.pageArtifacts({ limit: 200 }).items;
    const taskRows = this.#db.prepare('SELECT data FROM tasks ORDER BY id').all().map((r) => JSON.parse(r.data));
    const attempts = this.#db.prepare('SELECT id FROM attempts ORDER BY id').all().map((r) => this.getAttempt(r.id));
    const reviews = this.#db.prepare('SELECT data FROM reviews ORDER BY created_at').all().map((r) => JSON.parse(r.data));
    return { tasks: taskRows, attempts, artifacts, reviews };
  }
}
