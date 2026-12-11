import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { preflight } from './preflight.mjs';

const encode = (value) => JSON.stringify(value);
const hash = (value) => createHash('sha256').update(value).digest('hex');
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  return value;
}
function text(value, name, max = 500) {
  if (typeof value !== 'string' || !value.trim() || [...value].length > max) throw new Error(`INVALID_${name}`);
}
function imageMetadata(value) {
  if (!value || !/^[a-f0-9]{64}$/.test(value.sha256) || value.format !== 'png' || ![value.width, value.height, value.bytes].every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error('INVALID_IMAGE_METADATA');
  return { path: value.path, sha256: value.sha256, format: 'png', width: value.width, height: value.height, bytes: value.bytes };
}

export class OfflineLedger {
  #db;
  #config;
  #now;

  constructor({ config, path = ':memory:', now = Date.now }) {
    this.#config = structuredClone(config);
    this.#now = now;
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_groups (id TEXT PRIMARY KEY, split TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_hashes (sha256 TEXT PRIMARY KEY, group_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_ids (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES batches(id), fingerprint TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS artifacts (id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(id), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS review_tickets (hash TEXT PRIMARY KEY, artifact_id TEXT NOT NULL REFERENCES artifacts(id), expires INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, data TEXT);
      CREATE TABLE IF NOT EXISTS reviews (id TEXT PRIMARY KEY, artifact_id TEXT NOT NULL UNIQUE REFERENCES artifacts(id), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS exports (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL);
    `);
    const mode = this.#db.prepare('SELECT value FROM metadata WHERE key = ?').get('mode');
    if (mode && mode.value !== 'simulation_only_v1') { this.#db.close(); throw new Error('MOCK_ONLY'); }
    this.#db.prepare('INSERT OR IGNORE INTO metadata VALUES (?, ?)').run('mode', 'simulation_only_v1');
  }

  close() { this.#db.close(); }

  #transaction(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.#db.exec('COMMIT'); return value; }
    catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }

  #one(table, id) {
    const row = this.#db.prepare(`SELECT data FROM ${table} WHERE id = ?`).get(id);
    if (!row) throw new Error('NOT_FOUND');
    return JSON.parse(row.data);
  }

  #all(table) { return this.#db.prepare(`SELECT data FROM ${table} ORDER BY rowid`).all().map((row) => JSON.parse(row.data)); }
  #save(table, id, row) { this.#db.prepare(`UPDATE ${table} SET data = ? WHERE id = ?`).run(encode(row), id); }
  #event(kind, id) { this.#db.prepare('INSERT INTO events(data) VALUES (?)').run(encode({ kind, id, at: new Date(this.#now()).toISOString(), mode: 'simulation_only' })); }

  register(tasks, files, budget) {
    const report = preflight(tasks, ...this.#config);
    if (!report.valid) throw new Error('INVALID_TASK_INPUT');
    if (!budget || !['max_requests', 'max_candidates', 'max_attempts_per_task'].every((key) => Number.isSafeInteger(budget[key]) && budget[key] > 0)
      || budget.max_requests > 3 || budget.max_candidates > 3 || budget.max_attempts_per_task > 2) throw new Error('INVALID_OFFLINE_BUDGET');
    if (!Array.isArray(files) || files.length !== tasks.length) throw new Error('INVALID_IMAGE_METADATA');
    return this.#transaction(() => {
      const batchId = tasks[0].batch_id;
      const snapshot = { ...budget, config_sha256: hash(encode(canonical(this.#config))), mode: 'simulation_only' };
      const existing = this.#db.prepare('SELECT data FROM batches WHERE id = ?').get(batchId);
      if (existing && existing.data !== encode(snapshot)) throw new Error('BATCH_CONFLICT');
      if (!existing) this.#db.prepare('INSERT INTO batches VALUES (?, ?)').run(batchId, encode(snapshot));
      const existingTasks = this.#all('tasks').filter((row) => row.input.batch_id === batchId);
      const taskIds = new Set([...existingTasks.map((row) => row.task_id), ...tasks.map((row) => row.task_id)]);
      if (taskIds.size > this.#config[2].max_tasks) throw new Error('BATCH_TASK_LIMIT');
      let inserted = 0;
      for (const task of tasks) {
        const matched = files.filter((row) => row.task_id === task.task_id);
        if (matched.length !== 1 || matched[0].source_id !== task.source_id || matched[0].path !== task.input_images[0]) throw new Error('INVALID_IMAGE_METADATA');
        const source = imageMetadata(matched[0]);
        const fingerprint = hash(encode(canonical({ task, source })));
        const prior = this.#db.prepare('SELECT fingerprint FROM tasks WHERE id = ?').get(task.task_id);
        if (prior) {
          if (prior.fingerprint !== fingerprint) throw new Error('TASK_CONFLICT');
          continue;
        }
        const group = this.#db.prepare('SELECT split FROM source_groups WHERE id = ?').get(task.source_group_id);
        if (group && group.split !== task.split) throw new Error('SOURCE_CONFLICT');
        this.#db.prepare('INSERT OR IGNORE INTO source_groups VALUES (?, ?)').run(task.source_group_id, task.split);
        const knownHash = this.#db.prepare('SELECT group_id FROM source_hashes WHERE sha256 = ?').get(source.sha256);
        if (knownHash && knownHash.group_id !== task.source_group_id) throw new Error('SOURCE_CONFLICT');
        this.#db.prepare('INSERT OR IGNORE INTO source_hashes VALUES (?, ?)').run(source.sha256, task.source_group_id);
        const sourceFingerprint = hash(encode(canonical({ source, group: task.source_group_id, split: task.split })));
        const knownId = this.#db.prepare('SELECT fingerprint FROM source_ids WHERE id = ?').get(task.source_id);
        if (knownId && knownId.fingerprint !== sourceFingerprint) throw new Error('SOURCE_CONFLICT');
        this.#db.prepare('INSERT OR IGNORE INTO source_ids VALUES (?, ?)').run(task.source_id, sourceFingerprint);
        const row = { task_id: task.task_id, input: task, source, mode: 'simulation_only' };
        this.#db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?)').run(task.task_id, batchId, fingerprint, encode(row));
        this.#event('task_registered', task.task_id);
        inserted++;
      }
      return { inserted, mode: 'simulation_only', api_call_permitted: false };
    });
  }

  createAttempt(taskId, instruction) {
    return this.#transaction(() => {
      const task = this.#one('tasks', taskId);
      const history = this.#all('attempts').filter((row) => row.task_id === taskId);
      if (history.length) {
        const last = history.at(-1);
        if (!['failed', 'rejected', 'cancelled'].includes(last.status)) throw new Error('ATTEMPT_BLOCKED');
      }
      const batch = this.#one('batches', task.input.batch_id);
      if (batch.config_sha256 !== hash(encode(canonical(this.#config)))) throw new Error('CONFIG_CHANGED');
      if (history.length >= batch.max_attempts_per_task) throw new Error('ATTEMPT_LIMIT');
      const generationInstruction = instruction ?? task.input.instruction;
      text(generationInstruction, 'INSTRUCTION', 4000);
      const row = { attempt_id: randomUUID(), task_id: taskId, batch_id: task.input.batch_id, status: 'awaiting_approval', candidate_count: task.input.candidate_count,
        generation_instruction: generationInstruction, preset_id: task.input.preset_id, preset_version: this.#config[1].preset_version,
        provider_job_id: null, reserved_requests: 0, mode: 'simulation_only', created_at: new Date(this.#now()).toISOString() };
      this.#db.prepare('INSERT INTO attempts VALUES (?, ?, ?)').run(row.attempt_id, taskId, encode(row));
      this.#event('attempt_created', row.attempt_id);
      return row;
    });
  }

  getAttempt(id) { return this.#one('attempts', id); }

  approveAttempt(id, actor) {
    text(actor, 'ACTOR');
    return this.#transaction(() => {
      const row = this.getAttempt(id);
      if (row.status !== 'awaiting_approval') throw new Error('INVALID_STATE');
      row.status = 'queued'; row.approved_by = actor; row.approved_at = new Date(this.#now()).toISOString();
      this.#save('attempts', id, row); this.#event('mock_generation_approved', id);
      return row;
    });
  }

  beginSubmission(id) {
    return this.#transaction(() => {
      const row = this.getAttempt(id);
      if (row.status !== 'queued') throw new Error('INVALID_STATE');
      const batch = this.#one('batches', row.batch_id);
      const attempts = this.#all('attempts').filter((item) => item.batch_id === row.batch_id);
      const requests = attempts.reduce((sum, item) => sum + item.reserved_requests, 0);
      const candidates = attempts.reduce((sum, item) => sum + item.reserved_requests * item.candidate_count, 0);
      if (requests + 1 > batch.max_requests || candidates + row.candidate_count > batch.max_candidates) throw new Error('BUDGET_EXCEEDED');
      row.status = 'submitting'; row.reserved_requests = 1;
      this.#save('attempts', id, row); this.#event('mock_submission_reserved', id);
      return row;
    });
  }

  recordSubmission(id, providerJobId) {
    if (typeof providerJobId !== 'string' || !/^mock-[A-Za-z0-9-]{1,100}$/.test(providerJobId)) throw new Error('MOCK_ONLY');
    return this.#transaction(() => {
      const row = this.getAttempt(id);
      if (row.status !== 'submitting') throw new Error('INVALID_STATE');
      if (this.#all('attempts').some((other) => other.provider_job_id === providerJobId)) throw new Error('JOB_CONFLICT');
      row.provider_job_id = providerJobId; row.status = 'submitted';
      this.#save('attempts', id, row); this.#event('mock_job_recorded', id);
      return row;
    });
  }

  transition(id, next) {
    const allowed = {
      awaiting_approval: ['cancelled'], queued: ['cancelled'], submitting: ['unknown', 'failed'],
      submitted: ['running', 'generated', 'failed', 'cancelled'], running: ['generated', 'failed', 'cancelled'],
      generated: ['cancelled'], unknown: [],
    };
    return this.#transaction(() => {
      const row = this.getAttempt(id);
      if (!allowed[row.status]?.includes(next)) throw new Error('INVALID_STATE');
      row.status = next;
      this.#save('attempts', id, row); this.#event(`state_${next}`, id);
      return row;
    });
  }

  recordArtifact(id, value) {
    const image = imageMetadata(value);
    if (image.path !== `outputs/${id}.png`) throw new Error('INVALID_ARTIFACT_PATH');
    return this.#transaction(() => {
      const attempt = this.getAttempt(id);
      if (attempt.status !== 'generated') throw new Error('INVALID_STATE');
      const row = { artifact_id: randomUUID(), attempt_id: id, task_id: attempt.task_id, status: 'review_pending', ...image, mode: 'simulation_only' };
      this.#db.prepare('INSERT INTO artifacts VALUES (?, ?, ?)').run(row.artifact_id, id, encode(row));
      attempt.status = 'review_pending';
      this.#save('attempts', id, attempt); this.#event('mock_artifact_saved', row.artifact_id);
      return row;
    });
  }

  issueReview(artifactId, ttlSeconds = 3600) {
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 86400) throw new Error('INVALID_REVIEW_TTL');
    return this.#transaction(() => {
      const artifact = this.#one('artifacts', artifactId);
      if (artifact.status !== 'review_pending') throw new Error('INVALID_STATE');
      this.#db.prepare('UPDATE review_tickets SET revoked = 1 WHERE artifact_id = ? AND data IS NULL').run(artifactId);
      const token = randomBytes(32).toString('hex');
      const expires = this.#now() + ttlSeconds * 1000;
      this.#db.prepare('INSERT INTO review_tickets(hash, artifact_id, expires) VALUES (?, ?, ?)').run(hash(token), artifactId, expires);
      return { token, artifact_id: artifactId, expires_at: new Date(expires).toISOString(), mode: 'simulation_only' };
    });
  }

  decideReview({ token, decision, actor, reason }) {
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw new Error('INVALID_REVIEW');
    if (!['approve', 'reject', 'redo'].includes(decision)) throw new Error('INVALID_DECISION');
    text(actor, 'ACTOR'); text(reason, 'REASON', 2000);
    return this.#transaction(() => {
      const ticket = this.#db.prepare('SELECT * FROM review_tickets WHERE hash = ?').get(hash(token));
      if (!ticket) throw new Error('INVALID_REVIEW');
      if (ticket.revoked) throw new Error('REVIEW_REVOKED');
      if (ticket.data) {
        const prior = JSON.parse(ticket.data);
        if (prior.decision !== decision || prior.actor !== actor || prior.reason !== reason) throw new Error('REVIEW_ALREADY_CONSUMED');
        return prior;
      }
      if (ticket.expires <= this.#now()) throw new Error('REVIEW_EXPIRED');
      const artifact = this.#one('artifacts', ticket.artifact_id);
      const attempt = this.getAttempt(artifact.attempt_id);
      if (artifact.status !== 'review_pending' || attempt.status !== 'review_pending') throw new Error('INVALID_STATE');
      const review = { review_id: randomUUID(), artifact_id: artifact.artifact_id, attempt_id: artifact.attempt_id, decision, actor, reason, reviewed_at: new Date(this.#now()).toISOString(), mode: 'simulation_only' };
      artifact.status = decision === 'approve' ? 'approved' : 'rejected';
      attempt.status = artifact.status;
      this.#db.prepare('INSERT INTO reviews VALUES (?, ?, ?)').run(review.review_id, artifact.artifact_id, encode(review));
      this.#db.prepare('UPDATE review_tickets SET data = ? WHERE hash = ?').run(encode(review), hash(token));
      this.#save('artifacts', artifact.artifact_id, artifact); this.#save('attempts', attempt.attempt_id, attempt);
      this.#event(`review_${decision}`, artifact.artifact_id);
      return review;
    });
  }

  recoveryPlan() {
    const actions = { awaiting_approval: 'await_approval', queued: 'submit_mock_once', submitting: 'manual_reconcile', unknown: 'manual_reconcile', submitted: 'poll_mock_job', running: 'poll_mock_job', generated: 'save_mock_result', review_pending: 'await_review' };
    return this.#all('attempts').filter((row) => actions[row.status]).map((row) => ({ attempt_id: row.attempt_id, task_id: row.task_id, status: row.status, action: actions[row.status], mode: 'simulation_only', api_call_permitted: false }));
  }

  exportRows(mode = 'simulation_only') {
    if (mode !== 'simulation_only') throw new Error('MOCK_ONLY');
    return this.#transaction(() => this.#all('artifacts').filter((row) => row.status === 'approved').map((artifact) => {
      const attempt = this.getAttempt(artifact.attempt_id);
      const task = this.#one('tasks', attempt.task_id);
      const review = this.#all('reviews').find((row) => row.artifact_id === artifact.artifact_id && row.decision === 'approve');
      if (!review || attempt.status !== 'approved') throw new Error('INVALID_EXPORT_LINEAGE');
      return {
        schema_version: '1.0', mode: 'simulation_only', training_eligible: false,
        batch_id: task.input.batch_id, task_id: task.task_id, attempt_id: attempt.attempt_id, artifact_id: artifact.artifact_id,
        source_id: task.input.source_id, source_group_id: task.input.source_group_id, split: task.input.split,
        original_instruction: task.input.instruction, instruction: attempt.generation_instruction,
        source_path: task.source.path, source_sha256: task.source.sha256, output_path: artifact.path, output_sha256: artifact.sha256,
        review_id: review.review_id, reviewer: review.actor, reviewed_at: review.reviewed_at,
        workflow_version: 'offline-0.2.0', preset_id: attempt.preset_id, preset_version: attempt.preset_version,
        provider_job_id: attempt.provider_job_id, model: null,
      };
    }));
  }

  recordExport(exportId, rows) {
    text(exportId, 'EXPORT_ID', 100);
    return this.#transaction(() => {
      for (const row of rows) {
        const artifact = this.#one('artifacts', row.artifact_id);
        const review = this.#one('reviews', row.review_id);
        if (artifact.status !== 'approved' || review.artifact_id !== artifact.artifact_id || review.decision !== 'approve' || row.training_eligible !== false || row.mode !== 'simulation_only') throw new Error('INVALID_EXPORT_LINEAGE');
      }
      const value = { export_id: exportId, artifact_ids: rows.map((row) => row.artifact_id), review_ids: rows.map((row) => row.review_id), created_at: new Date(this.#now()).toISOString(), mode: 'simulation_only', training_eligible: false };
      this.#db.prepare('INSERT INTO exports VALUES (?, ?)').run(exportId, encode(value));
      this.#event('simulation_export_recorded', exportId);
      return value;
    });
  }

  snapshot() {
    const attempts = this.#all('attempts');
    return { mode: 'simulation_only', api_call_permitted: false,
      batches: this.#db.prepare('SELECT id, data FROM batches ORDER BY rowid').all().map((row) => ({ batch_id: row.id, ...JSON.parse(row.data) })),
      tasks: this.#all('tasks'), attempts, artifacts: this.#all('artifacts'), reviews: this.#all('reviews'), exports: this.#all('exports'),
      events: this.#db.prepare('SELECT data FROM events ORDER BY sequence').all().map((row) => JSON.parse(row.data)),
      usage: { reserved_requests: attempts.reduce((sum, row) => sum + row.reserved_requests, 0), reserved_candidates: attempts.reduce((sum, row) => sum + row.reserved_requests * row.candidate_count, 0), actual_cost: null, currency: null },
    };
  }
}
