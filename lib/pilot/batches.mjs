import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, lstatSync, readdirSync } from 'node:fs';
import { readFile, realpath, lstat } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { root } from '../../scripts/common.mjs';
import { evaluateProductionGate } from './providers/production-gate.mjs';
import { inspectPng } from '../files.mjs';
import { imageLimits } from './tasks.mjs';
import { readIndexedImage } from './vision/dataset.mjs';
import { createSingleTask, selectSingleVariant, bindSingleGroup } from './single.mjs';
import { writeImmutableFile } from './immutable-file.mjs';
import { currentCandidates } from './vision/candidates.mjs';
import { readSampleEvidence } from './vision/closeout.mjs';

const canonical = (v) => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v;
const absolutePath = (value) => typeof value === 'string' && (isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value));
const encode = (v) => JSON.stringify(canonical(v));
const hash = (v) => createHash('sha256').update(v).digest('hex');
const safeCode = (error) => /^[A-Z][A-Z0-9_]{0,99}$/.test(error.message) ? error.message : 'BATCH_STEP_FAILED';
export function batchId(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(value)) throw Error('INVALID_BATCH_ID'); return value; }
function safeDir(path) { mkdirSync(path, { recursive: true }); const info = lstatSync(path); if (!info.isDirectory() || info.isSymbolicLink()) throw Error('UNSAFE_BATCH_DIRECTORY'); }
function text(value, max, code) { if (typeof value !== 'string' || !value.trim() || value.length > max) throw Error(code); }
export function validateBatchManifest(value) {
  if (!value || value.schema_version !== '1.0' || value.training_eligible !== false || value.auto_approve_permitted !== false || !['probe', 'P6', 'P7'].includes(value.phase) || !['unassigned', 'calibration'].includes(value.collection)) throw Error('INVALID_BATCH_MANIFEST');
  batchId(value.id);
  const gate = evaluateProductionGate({ config: value.generation, env: { IMAGE_API_KEY: 'manifest-validation-only' } }); if (!gate.ok || value.generation.source_upload_authorized !== true) throw Error('INVALID_BATCH_PROVIDER');
  const policy = value.policy;
  if (!policy || policy.batch_permitted !== false || policy.training_eligible !== false || policy.auto_approve_permitted !== false || policy.maxPlanRequests !== 2 || policy.maxGenerationRequests !== 1 || policy.maxReviewRequests !== 1 || !Array.isArray(policy.categories) || !policy.categories.length) throw Error('INVALID_BATCH_POLICY');
  text(policy.version, 100, 'INVALID_BATCH_POLICY'); text(policy.visionModel, 100, 'INVALID_BATCH_POLICY');
  if (!Array.isArray(value.entries) || !value.entries.length || value.entries.length > 1000) throw Error('INVALID_BATCH_COUNT');
  const runs = new Set(); const operations = new Set(); const groups = new Set(); const sourceIds = new Set(); const hashes = new Set(); const categories = new Map(); let candidates = 0;
  const addRun = (id) => { batchId(id); if (runs.has(id)) throw Error('DUPLICATE_BATCH_ID'); runs.add(id); };
  for (const entry of value.entries) {
    const source = entry.source;
    if (!source || !/^[a-f0-9]{64}$/.test(source.sha256 ?? '') || !policy.categories.includes(source.category)) throw Error('INVALID_BATCH_SOURCE');
    batchId(source.id); batchId(source.source_group_id);
    const key = (item) => value.phase === 'P6' ? `${source.category}|${item}` : item;
    if (groups.has(key(source.source_group_id)) || sourceIds.has(key(source.id)) || hashes.has(key(source.sha256))) throw Error('DUPLICATE_SOURCE_GROUP');
    groups.add(key(source.source_group_id)); sourceIds.add(key(source.id)); hashes.add(key(source.sha256));
    addRun(entry.planRunId);
    if (!entry.rule || entry.rule.approved !== true || !Array.isArray(entry.rule.required_preserves) || entry.rule.required_preserves.some((v) => typeof v !== 'string')) throw Error('INVALID_BATCH_RULE');
    batchId(entry.rule.id); text(entry.rule.version, 100, 'INVALID_BATCH_RULE');
    if (!Array.isArray(entry.variants) || !entry.variants.length || entry.variants.length > 4) throw Error('INVALID_BATCH_VARIANTS');
    const indices = new Set();
    for (const variant of entry.variants) {
      addRun(variant.runId);
      if (!Number.isInteger(variant.index) || variant.index < 0 || variant.index > 3 || indices.has(variant.index) || !/^[A-Za-z0-9_-]{1,100}$/.test(variant.operationId ?? '') || operations.has(variant.operationId)) throw Error('DUPLICATE_BATCH_OPERATION');
      indices.add(variant.index); operations.add(variant.operationId); candidates++;
    }
    categories.set(source.category, (categories.get(source.category) ?? 0) + entry.variants.length);
  }
  if (candidates > 1000 || value.phase === 'probe' && candidates > 20 || value.phase === 'P6' && (value.entries.some((entry) => entry.variants.length !== 4) || candidates !== value.entries.length * 4) || value.phase === 'P7' && candidates !== 100) throw Error('BATCH_PHASE_COUNT_INVALID');
  if (value.phase === 'P7' && (!Number.isInteger(value.chunkIndex) || value.chunkIndex < 1 || value.chunkIndex > 10 || !value.campaignId || value.chunkIndex > 1 && !value.predecessorId)) throw Error('P7_PREDECESSOR_REQUIRED');
  if (value.campaignId) batchId(value.campaignId);
  if (value.predecessorId) batchId(value.predecessorId);
  if (!Array.isArray(value.grants)) throw Error('INVALID_BATCH_GRANTS');
  const grantIds = new Set(); const covered = new Set();
  if (value.phase === 'P6' && (value.acceptance?.confirmed !== true || value.acceptance.budgetsConfirmed !== true || !/^[A-Za-z0-9_-]{1,100}$/.test(value.acceptance.archiveLocationId ?? ''))) throw Error('P6_BUSINESS_CONFIRMATION_REQUIRED');
  if (value.phase === 'P6') {
    for (const entry of value.entries) {
      if (!absolutePath(entry.source.path)) throw Error('P6_SOURCE_PATH_REQUIRED');
      if (entry.variants.map((variant) => variant.index).sort().join(',') !== '0,1,2,3') throw Error('P6_VARIANTS_REQUIRED');
    }
    if (!value.budgets) throw Error('P6_BUDGET_REQUIRED');
    for (const [stage, expected] of [['plan', value.entries.length], ['generation', candidates], ['review', candidates]]) {
      const budget = value.budgets[stage];
      if (!budget || budget.base !== expected || budget.headroom !== Math.ceil(expected * .1) || budget.cap !== budget.base + budget.headroom) throw Error('P6_BUDGET_INVALID');
    }
    if (value.limits.plan !== value.budgets.plan.cap || value.limits.generation !== value.budgets.generation.cap || value.limits.review !== value.budgets.review.cap) throw Error('P6_BUDGET_INVALID');
  }
  for (const grant of value.grants) {
    if (grant.approved !== true || !/^[A-Za-z0-9_-]{1,100}$/.test(grant.id ?? '') || grantIds.has(grant.id) || grant.previousLimit !== value.generation.maxRequests || !Number.isInteger(grant.additionalRequests) || grant.additionalRequests < 1 || grant.additionalRequests > 10 || !Array.isArray(grant.operationIds) || grant.operationIds.length !== grant.additionalRequests) throw Error('INVALID_BATCH_GRANT');
    text(grant.evidenceRef, 2000, 'INVALID_BATCH_GRANT'); grantIds.add(grant.id);
    for (const operation of grant.operationIds) { if (!operations.has(operation) || covered.has(operation)) throw Error('INVALID_BATCH_GRANT'); covered.add(operation); }
  }
  for (const entry of value.entries) for (const variant of entry.variants) if ((variant.quotaGrantId || value.phase !== 'probe') && !value.grants.some((g) => g.id === variant.quotaGrantId && g.operationIds.includes(variant.operationId))) throw Error('INVALID_BATCH_GRANT');
  if (value.phase !== 'probe' && covered.size !== candidates) throw Error('BATCH_GRANT_COVERAGE_REQUIRED');
  const expectedLimits = value.phase === 'P6' ? { generation: value.budgets.generation.cap, plan: value.budgets.plan.cap, review: value.budgets.review.cap, vision: value.budgets.plan.cap + value.budgets.review.cap } : { generation: candidates, plan: value.entries.length * 2, review: candidates, vision: value.entries.length * 2 + candidates };
  if (!value.limits || Object.entries(expectedLimits).some(([key, count]) => value.limits[key] !== count)) throw Error('BATCH_LIMIT_CONFLICT');
  const steps = [];
  value.entries.forEach((entry, entryIndex) => {
    steps.push({ stage: 'plan', entryIndex, runId: entry.planRunId });
    entry.variants.forEach((variant, variantIndex) => { for (const stage of ['select', 'generate', 'review']) steps.push({ stage, entryIndex, variantIndex, runId: variant.runId }); });
  });
  return { manifest: value, candidates, steps };
}
export class BatchLedger {
  #db;
  constructor(home) {
    safeDir(home); const path = resolve(home, 'batch.sqlite');
    try { if (lstatSync(path).isSymbolicLink()) throw Error('UNSAFE_BATCH_DATABASE'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA busy_timeout=30000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS manifest(id INTEGER PRIMARY KEY CHECK(id=1),fingerprint TEXT NOT NULL,data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS approval(id INTEGER PRIMARY KEY CHECK(id=1),operation_id TEXT NOT NULL UNIQUE,data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS batch(id INTEGER PRIMARY KEY CHECK(id=1),paused INTEGER NOT NULL DEFAULT 0); INSERT OR IGNORE INTO batch(id) VALUES(1); CREATE TABLE IF NOT EXISTS steps(seq INTEGER PRIMARY KEY,step_id TEXT UNIQUE NOT NULL,stage TEXT NOT NULL,data TEXT NOT NULL,state TEXT NOT NULL DEFAULT \'ready\',result TEXT NOT NULL DEFAULT \'null\',owner TEXT,fence INTEGER NOT NULL DEFAULT 0,lease_until INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,data TEXT NOT NULL,at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS budget(stage TEXT PRIMARY KEY,base INTEGER NOT NULL,headroom INTEGER NOT NULL,cap INTEGER NOT NULL,reserved INTEGER NOT NULL DEFAULT 0);');
  }
  close() { this.#db.close(); }
  #tx(fn) { this.#db.exec('BEGIN IMMEDIATE'); try { const r = fn(); this.#db.exec('COMMIT'); return r; } catch (error) { this.#db.exec('ROLLBACK'); throw error; } }
  #event(kind, data = {}) { this.#db.prepare('INSERT INTO events(kind,data,at) VALUES(?,?,?)').run(kind, encode(data), Date.now()); }
  manifest() { const row = this.#db.prepare('SELECT * FROM manifest WHERE id=1').get(); if (!row || hash(row.data) !== row.fingerprint) throw Error('BATCH_MANIFEST_CONFLICT'); return JSON.parse(row.data); }
  register(manifest) {
    const checked = validateBatchManifest(manifest); const data = encode(manifest); const fingerprint = hash(data);
    this.#tx(() => {
      const prior = this.#db.prepare('SELECT fingerprint FROM manifest WHERE id=1').get(); if (prior) { if (prior.fingerprint !== fingerprint) throw Error('BATCH_MANIFEST_CONFLICT'); return; }
      this.#db.prepare('INSERT INTO manifest VALUES(1,?,?)').run(fingerprint, data);
      checked.steps.forEach((step, index) => this.#db.prepare('INSERT INTO steps(seq,step_id,stage,data) VALUES(?,?,?,?)').run(index, `step-${index}-${hash(`${fingerprint}:${index}`).slice(0, 16)}`, step.stage, encode(step)));
      for (const [stage, budget] of Object.entries(checked.manifest.budgets ?? {})) this.#db.prepare('INSERT INTO budget VALUES(?,?,?,?,0)').run(stage, budget.base, budget.headroom, budget.cap);
      this.#event('manifest_frozen');
    }); return this.status();
  }
  approve(input) {
    const { fingerprint, actor, reason, confirmUpload, operationId } = input;
    text(actor, 100, 'ACTOR_REQUIRED'); text(reason, 2000, 'REASON_REQUIRED'); text(operationId, 100, 'OPERATION_REQUIRED'); if (confirmUpload !== true) throw Error('UPLOAD_APPROVAL_REQUIRED');
    return this.#tx(() => {
      const status = this.status(); if (status.fingerprint !== fingerprint) throw Error('FINGERPRINT_CONFLICT'); const data = encode(input);
      const prior = this.#db.prepare('SELECT data FROM approval WHERE id=1').get(); if (prior) { if (prior.data !== data) throw Error('APPROVAL_CONFLICT'); return this.status(); }
      this.#db.prepare('INSERT INTO approval VALUES(1,?,?)').run(operationId, data); this.#event('manifest_approved'); return this.status();
    });
  }
  #bound(fingerprint) { if (this.status().fingerprint !== fingerprint) throw Error('FINGERPRINT_CONFLICT'); if (!this.#db.prepare('SELECT 1 FROM approval WHERE id=1').get()) throw Error('APPROVAL_REQUIRED'); }
  status() {
    const manifest = this.manifest(); const summary = this.#db.prepare('SELECT state,COUNT(*) n FROM steps GROUP BY state').all(); const total = summary.reduce((s, r) => s + r.n, 0);
    const completed = summary.find((r) => r.state === 'completed')?.n ?? 0;
      const row = this.#db.prepare("SELECT * FROM steps WHERE state NOT IN ('completed','failed') ORDER BY seq LIMIT 1").get(); const paused = Boolean(this.#db.prepare('SELECT paused FROM batch WHERE id=1').get().paused); const failedSteps = this.#db.prepare("SELECT COUNT(*) c FROM steps WHERE state='failed'").get().c;
    const current = row ? { ...JSON.parse(row.data), index: row.seq, stepId: row.step_id, state: row.state, result: JSON.parse(row.result), queuedAt: this.#db.prepare("SELECT MIN(at) at FROM events WHERE kind='step_queued' AND json_extract(data,'$.stepId')=?").get(row.step_id).at ?? null } : null;
    const approved = Boolean(this.#db.prepare('SELECT 1 FROM approval WHERE id=1').get());
    return { batchId: manifest.id, phase: manifest.phase, acceptance: manifest.acceptance ?? null, categories: [...new Set(manifest.entries.map((e) => e.source.category))], budgets: Object.fromEntries(this.#db.prepare('SELECT * FROM budget').all().map((row) => [row.stage, { base: row.base, headroom: row.headroom, cap: row.cap, reserved: row.reserved }])), fingerprint: hash(encode(manifest)), candidates: manifest.entries.reduce((s, e) => s + e.variants.length, 0), steps: total, completedSteps: completed, failedSteps, approved, state: !approved ? 'draft' : paused ? 'paused' : !row ? 'awaiting_human_review' : row.state === 'ready' ? 'ready' : row.state, current, limits: manifest.limits, events: this.#db.prepare('SELECT kind,data,at FROM events ORDER BY seq DESC LIMIT 30').all().map((r) => ({ kind: r.kind, ...JSON.parse(r.data), at: r.at })), training_eligible: false, auto_approve_permitted: false };
  }
  next({ fingerprint, expectedStep }) {
    return this.#tx(() => {
      this.#bound(fingerprint); const status = this.status();
      if (!Number.isInteger(expectedStep) || expectedStep < 0) throw Error('STEP_CONFLICT');
      if (!status.current || expectedStep < status.current.index) return status;
      if (expectedStep !== status.current.index) throw Error('STEP_CONFLICT');
      if (status.state === 'paused') throw Error('BATCH_PAUSED');
      if (status.current.state === 'ready') { this.#db.prepare("UPDATE steps SET state='queued' WHERE seq=? AND state='ready'").run(expectedStep); this.#event('step_queued', { stepId: status.current.stepId }); }
      return this.status();
    });
  }
  claim({ now = Date.now() } = {}) {
    return this.#tx(() => {
      if (!this.#db.prepare('SELECT 1 FROM approval WHERE id=1').get() || this.#db.prepare('SELECT paused FROM batch WHERE id=1').get().paused) return null;
      const row = this.#db.prepare("SELECT * FROM steps WHERE state NOT IN ('completed','failed') ORDER BY seq LIMIT 1").get();
      if (!row || !(row.state === 'queued' || row.state === 'running' && row.lease_until <= now)) return null;
      const owner = randomUUID(); const fence = row.fence + 1; const recovering = row.state === 'running';
      this.#db.prepare("UPDATE steps SET state='running',owner=?,fence=?,lease_until=? WHERE seq=?").run(owner, fence, now + 60000, row.seq);
      this.#event(recovering ? 'step_recovering' : 'step_started', { stepId: row.step_id }); return { ...JSON.parse(row.data), index: row.seq, stepId: row.step_id, owner, fence, recovering };
    });
  }
  reserveBudget(stage) {
    return this.#tx(() => {
      const row = this.#db.prepare('SELECT * FROM budget WHERE stage=?').get(stage); if (!row) return null;
      if (row.reserved >= row.cap) throw Error('BATCH_STAGE_CAP_REACHED');
      this.#db.prepare('UPDATE budget SET reserved=reserved+1 WHERE stage=?').run(stage);
      this.#event('stage_reserved', { stage, reserved: row.reserved + 1, cap: row.cap }); return row.reserved + 1;
    });
  }
  budgetHook() { return { reserve: (stage) => this.reserveBudget(stage) }; }
  failEntry(entryIndex, code) {
    return this.#tx(() => {
      const rows = this.#db.prepare("SELECT seq,data FROM steps WHERE state IN ('ready','queued')").all(); let count = 0;
      for (const row of rows) { const data = JSON.parse(row.data); if (data.entryIndex !== entryIndex) continue; this.#db.prepare("UPDATE steps SET state='failed',result=? WHERE seq=?").run(encode({ state: 'failed_candidate', code }), row.seq); count++; }
      if (count) this.#event('entry_failed', { entryIndex, code, steps: count });
      return count;
    });
  }
  #lease(token, now = Date.now()) { const row = this.#db.prepare('SELECT * FROM steps WHERE seq=?').get(token.index); if (!row || row.state !== 'running' || row.owner !== token.owner || row.fence !== token.fence || row.lease_until <= now) throw Error('BATCH_LEASE_LOST'); }
  heartbeat(token) { this.#lease(token); this.#db.prepare('UPDATE steps SET lease_until=? WHERE seq=? AND owner=? AND fence=?').run(Date.now() + 60000, token.index, token.owner, token.fence); }
  finish(token, result, { now = Date.now() } = {}) {
    const state = result.state === 'completed' ? 'completed' : result.state === 'failed_candidate' ? 'failed' : ['unknown', 'blocked', 'needs_human'].includes(result.state) ? result.state : 'blocked';
    return this.#tx(() => { this.#lease(token, now); this.#db.prepare('UPDATE steps SET state=?,result=?,owner=NULL,lease_until=0 WHERE seq=?').run(state, encode(result), token.index); this.#event(`step_${state}`, { stepId: token.stepId, code: result.code ?? null }); return this.status(); });
  }
  control(action, fingerprint) {
    return this.#tx(() => {
      this.#bound(fingerprint); if (!['pause', 'resume'].includes(action)) throw Error('INVALID_BATCH_ACTION');
      this.#db.prepare('UPDATE batch SET paused=? WHERE id=1').run(action === 'pause' ? 1 : 0);
      if (action === 'resume') this.#db.prepare("UPDATE steps SET state='queued' WHERE seq=(SELECT MIN(seq) FROM steps WHERE state!='completed') AND state IN ('unknown','blocked')").run();
      this.#event(action); return this.status();
    });
  }
}

export class BatchController {
  constructor({ home = resolve(root, 'runtime-data/batches'), manifests = resolve(root, 'runtime-data/batch-manifests'), service = null } = {}) { this.home = home; this.manifests = manifests; this.service = service; }
  open(id, create = false) {
    batchId(id); const path = resolve(this.home, id);
    if (create) { safeDir(this.home); safeDir(path); }
    try {
      for (const directory of [this.home, path]) { const info = lstatSync(directory); if (!info.isDirectory() || info.isSymbolicLink()) throw Error('UNSAFE_BATCH_DIRECTORY'); }
      const info = lstatSync(resolve(path, 'batch.sqlite')); if (!info.isFile() || info.isSymbolicLink()) throw Error('UNSAFE_BATCH_DATABASE');
    } catch (error) { if (error.code !== 'ENOENT') throw error; if (!create) throw Error('BATCH_NOT_FOUND'); }
    return new BatchLedger(path);
  }
  async register(id) {
    batchId(id); const base = await realpath(this.manifests); const path = await realpath(resolve(base, `${id}.json`)); const rel = relative(base, path);
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || (await lstat(path)).size > 8 * 1024 * 1024) throw Error('UNSAFE_BATCH_MANIFEST');
    const manifest = JSON.parse(await readFile(path, 'utf8')); if (manifest.id !== id) throw Error('BATCH_MANIFEST_CONFLICT');
    const ledger = this.open(id, true); try { return ledger.register(manifest); } finally { ledger.close(); }
  }
  with(id, fn) { const ledger = this.open(id); try { return fn(ledger); } finally { ledger.close(); } }
  status(id) { return this.with(id, (l) => l.status()); }
  async approve(id, input) {
    const state = this.status(id); if (input.fingerprint !== state.fingerprint) throw Error('FINGERPRINT_CONFLICT');
    const manifest = this.with(id, (l) => l.manifest());
    if (manifest.phase === 'P7' && manifest.chunkIndex > 1) {
      const prior = this.status(manifest.predecessorId); const previous = this.with(manifest.predecessorId, (l) => l.manifest());
      if (prior.state !== 'awaiting_human_review' || previous.phase !== 'P7' || previous.campaignId !== manifest.campaignId || previous.chunkIndex !== manifest.chunkIndex - 1) throw Error('P7_PREDECESSOR_INCOMPLETE');
      for (const entry of previous.entries) for (const variant of entry.variants) {
        const path = resolve(root, 'runtime-data/pilot', variant.runId, 'ledger.sqlite'); const db = new DatabaseSync(path, { readOnly: true });
        try {
          const row = db.prepare('SELECT status FROM artifacts LIMIT 1').get();
          if (!row || !['approved', 'rejected'].includes(row.status)) throw Error('P7_PREDECESSOR_HUMAN_REVIEW_REQUIRED');
          if (row.status === 'approved' && !db.prepare("SELECT 1 FROM exports WHERE state='completed' LIMIT 1").get()) throw Error('P7_PREDECESSOR_EXPORT_REQUIRED');
        } finally { db.close(); }
        if (!this.service) throw Error('P7_PREDECESSOR_VERIFICATION_REQUIRED');
        const status = await this.service.status(variant.runId);
        if (status.stats.approved) {
          let verified = false;
          for (const item of status.exports) if (item.state === 'completed') { try { await this.service.verifyExport(variant.runId, item.export_id); verified = true; break; } catch {} }
          if (!verified) throw Error('P7_PREDECESSOR_EXPORT_REQUIRED');
        }
      }
    }
    return this.with(id, (l) => l.approve(input));
  }
  next(id, input) { return this.with(id, (l) => l.next(input)); }
  control(id, action, fingerprint) {
    if (action === 'resume') {
      const current = this.status(id).current;
      if (current && ['unknown', 'blocked'].includes(current.state)) {
        const path = resolve(root, 'runtime-data/pilot', current.runId, 'single.sqlite');
        try {
          const db = new DatabaseSync(path, { readOnly: true });
          try { const row = db.prepare('SELECT state FROM stages WHERE stage=?').get(current.stage); if (row && ['unknown', 'review_unknown', 'running', 'blocked', 'needs_human'].includes(row.state) && current.stage !== 'generate') throw Error('BATCH_RECONCILIATION_REQUIRED'); } finally { db.close(); }
        } catch (error) { if (error.message === 'BATCH_RECONCILIATION_REQUIRED') throw error; if (error.code !== 'ENOENT' && error.code !== 'ERR_SQLITE_ERROR') throw error; }
      }
    }
    return this.with(id, (l) => l.control(action, fingerprint));
  }
  async preflight(id) {
    const status = this.status(id); const manifest = this.with(id, (l) => l.manifest());
    if (manifest.phase === 'P6') for (const entry of manifest.entries) if (!absolutePath(entry.source.path ?? '')) throw Error('P6_SOURCE_PATH_REQUIRED');
    for (const entry of manifest.entries) {
      const source = resolve(root, 'runtime-data/batch-inputs', entry.source.sha256 + '.png');
      if (inspectPng(await readFile(source), imageLimits).sha256 !== entry.source.sha256) throw Error('BATCH_SOURCE_CHANGED');
    }
    return { ...status, inputs_ready: true, credentialsRequiredInHostWorker: true, no_external_calls: true };
  }
  async processOne(id) {
    if (process.platform !== 'win32') throw Error('BATCH_HOST_WORKER_WINDOWS_REQUIRED');
    if (!this.service) throw Error('BATCH_HOST_WORKER_REQUIRED');
    const ledger = this.open(id); let token; let heartbeat;
    try {
      token = ledger.claim(); if (!token) return ledger.status();
      const manifest = ledger.manifest(); const entry = manifest.entries[token.entryIndex]; const variant = entry.variants[token.variantIndex]; const stageBudget = manifest.budgets ? ledger.budgetHook() : null;
      const timer = () => { try { ledger.heartbeat(token); } catch {} }; heartbeat = setInterval(timer, 10000);
      let value; let result;
      try {
        if (token.stage === 'plan') {
          const home = resolve(root, 'runtime-data/pilot', entry.planRunId);
          const sourceBytes = await readFile(resolve(root, 'runtime-data/batch-inputs', entry.source.sha256 + '.png'));
          if (inspectPng(sourceBytes, imageLimits).sha256 !== entry.source.sha256) throw Error('BATCH_SOURCE_CHANGED');
          await createSingleTask({ directory: home, sourceBytes, source: entry.source, instruction: null, collection: manifest.collection, policy: manifest.policy, generation: manifest.generation, rule: entry.rule, groupHome: this.service.groupHome });
          const state = await this.service.singleStatus(entry.planRunId);
          await this.#approveStage(entry.planRunId, 'plan', state, ledger.status().fingerprint);
          value = await this.service.executeSingle(entry.planRunId, { stage: 'plan', stageBudget });
          const stop = ['PLANNER_CALL_FAILED', 'VISION_CALL_UNKNOWN', 'PLANNING_EVIDENCE_REQUIRED', 'API_KEY_REQUIRED', 'BATCH_STAGE_CAP_REACHED'];
          if (value.status === 'planned') result = { state: 'completed', code: null };
          else if (stop.includes(value.code)) result = { state: 'unknown', code: value.code };
          else { ledger.failEntry(token.entryIndex, value.code ?? 'PLAN_FAILED'); result = { state: 'failed_candidate', code: value.code ?? 'PLAN_FAILED' }; }
        } else if (token.stage === 'select') {
          const grant = manifest.grants.find((g) => g.id === variant.quotaGrantId) ?? null;
          value = await selectSingleVariant({ home: resolve(root, 'runtime-data/pilot', entry.planRunId), directory: resolve(root, 'runtime-data/pilot', variant.runId), variantIndex: variant.index, groupHome: this.service.groupHome, operationId: variant.operationId, quotaApproval: grant });
          result = { state: 'completed' };
        } else {
          const state = await this.service.singleStatus(variant.runId);
          await this.#approveStage(variant.runId, token.stage, state, ledger.status().fingerprint);
          value = await this.service.executeSingle(variant.runId, { stage: token.stage, stageBudget });
          const current = await this.service.singleStatus(variant.runId);
          const phase = current.stages[token.stage].state; const generated = current.stages.generate?.result;
          if (token.stage === 'generate' && phase === 'blocked' && generated?.request_sent === false) result = { state: 'failed_candidate', code: generated.code ?? value.code ?? 'GENERATE_NOT_ACCEPTED' };
          else result = { state: token.stage === 'generate' && phase === 'stored' || token.stage === 'review' && phase === 'reviewed' ? 'completed' : ['unknown', 'review_unknown'].includes(phase) ? 'unknown' : 'blocked', code: value.code ?? value.reason_code ?? null };
        }
      } catch (error) {
        if (error.message === 'BATCH_STAGE_CAP_REACHED') result = { state: 'blocked', code: error.message };
        else if (token.stage === 'generate' && error.request_sent === false && error.acceptance === 'not_accepted') result = { state: 'failed_candidate', code: safeCode(error) };
        else result = { state: 'blocked', code: safeCode(error) };
      }
      return ledger.finish(token, result);
    } finally { clearInterval(heartbeat); ledger.close(); }
  }
  async #approveStage(runId, stage, status, fingerprint) {
    const prior = status.approvals.find((r) => r.stage === stage);
    return this.service.approveSingle(runId, { stage, fingerprint: status.fingerprint, actor: 'batch-approved-owner', reason: prior?.reason ?? `Bound batch ${fingerprint}`, operationId: prior?.operationId ?? `stage-${hash(`${fingerprint}:${runId}:${stage}`).slice(0, 40)}`, confirmUpload: true });
  }
  async artifacts(id, { cursor = '', limit = 12, status = '', category = '' } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50 || !/^\d*$/.test(cursor)) throw Error('INVALID_BATCH_PAGE');
    const manifest = this.with(id, (l) => l.manifest()); const all = manifest.entries.flatMap((e) => e.variants.map((v) => ({ ...v, entry: e.source.category, category: e.source.category })));
    const rows = category ? all.filter((row) => row.category === category) : all;
    const start = Number(cursor || 0); const items = []; let index = start;
    for (; index < rows.length && items.length < limit; index++) {
      const row = rows[index]; let page;
      try { page = await this.service.artifacts(row.runId, { limit: 1 }); } catch (error) { if (error.message === 'RUN_NOT_FOUND') continue; throw error; }
      const artifact = page.items[0]; if (!artifact || status && artifact.status !== status) continue;
      items.push({ run_id: row.runId, entry: row.entry, category: row.category, artifact_id: artifact.artifact_id, revision: artifact.revision, status: artifact.status, instruction: artifact.instruction, reviewed: artifact.ai_review?.state === 'reviewed', ai: artifact.ai_review?.result ?? null, source_url: `/api/pilot/runs/${row.runId}/single/source`, target_url: `/api/pilot/runs/${row.runId}/artifacts/${artifact.artifact_id}/target` });
    }
    return { items, total: rows.length, nextCursor: index < rows.length ? String(index) : null, training_eligible: false };
  }
}

export async function prepareBatchManifest({ id, phase = 'probe', collection = 'unassigned', selections, generation, policy, rules, chunkIndex = null, campaignId = null, predecessorId = null, snapshot: suppliedSnapshot = null, acceptance = null, protectedBindings = true }) {
  batchId(id); const entries = []; const grants = []; const inputs = resolve(root, 'runtime-data/batch-inputs'); safeDir(inputs);
  const snapshot = suppliedSnapshot ?? JSON.parse(await readFile(resolve(root, policy.snapshot), 'utf8'));
  if (resolve(snapshot.source_root) !== resolve(rules.source_root) || rules.approved !== true) throw Error('DATASET_ROOT_CONFLICT');
  const groupsHome = resolve(root, 'runtime-data/single-groups');
  for (const candidate of protectedBindings ? await currentCandidates(root) : []) {
    const evidence = await readSampleEvidence(candidate.directory); const source = snapshot.sources.find((row) => row.sha256 === evidence.source.sha256);
    if (source) await bindSingleGroup(groupsHome, source, 'calibration');
  }
  for (const [index, item] of selections.entries()) {
    if (!Number.isInteger(item.variants) || phase === 'P6' && item.variants !== 4 || phase !== 'P6' && (item.variants < 1 || item.variants > 2) || resolve(item.source.root) !== resolve(rules.source_root) || !absolutePath(item.source.path ?? '')) throw Error('INVALID_BATCH_SELECTION');
    await bindSingleGroup(groupsHome, item.source, collection, { adoptCalibration: phase === 'P6' });
    const sourceBytes = await readIndexedImage(item.source); await writeImmutableFile(resolve(inputs, item.source.sha256 + '.png'), sourceBytes);
    const prefix = `${id}-${String(index + 1).padStart(4, '0')}`;
    const rule = rules.categories.find((r) => r.category === item.source.category); if (!rule) throw Error('BATCH_RULE_MISSING');
    const variants = Array.from({ length: item.variants }, (_, i) => ({ index: i, runId: batchId(`${prefix}-${i}`), operationId: `${prefix}-${i}` }));
    entries.push({ source: { id: item.source.id, category: item.source.category, sha256: item.source.sha256, source_group_id: item.source.source_group_id, path: item.source.path, prior_phases: item.source.prior_phases ?? [] }, planRunId: batchId(`${prefix}-plan`), rule: { ...rule, ...rules.common, version: rules.version, approved: rules.approved }, variants });
  }
  const all = entries.flatMap((e) => e.variants);
  for (let index = 0; index < all.length; index += 10) {
    const chunk = all.slice(index, index + 10); const grantId = `${id}-grant-${index / 10 + 1}`;
    grants.push({ approved: true, id: grantId, previousLimit: generation.maxRequests, additionalRequests: chunk.length, operationIds: chunk.map((v) => v.operationId), evidenceRef: `batch-manifest-${id}` }); chunk.forEach((v) => { v.quotaGrantId = grantId; });
  }
  const budgets = phase === 'P6' ? Object.fromEntries([['plan', entries.length], ['generation', all.length], ['review', all.length]].map(([stage, base]) => [stage, { base, headroom: Math.ceil(base * .1), cap: base + Math.ceil(base * .1) }])) : null;
  const limits = phase === 'P6' ? { generation: budgets.generation.cap, plan: budgets.plan.cap, review: budgets.review.cap, vision: budgets.plan.cap + budgets.review.cap } : { generation: all.length, plan: entries.length * 2, review: all.length, vision: entries.length * 2 + all.length };
  const manifest = { schema_version: '1.0', id, phase, collection, chunkIndex, campaignId, predecessorId, ...(acceptance ? { acceptance } : {}), entries, grants, generation, policy: phase === 'P6' ? { ...policy, planVariants: 4, planPromptVersion: 'p6-v1' } : policy, ...(budgets ? { budgets } : {}), limits, training_eligible: false, auto_approve_permitted: false };
  validateBatchManifest(manifest); const dir = resolve(root, 'runtime-data/batch-manifests'); safeDir(dir); await writeImmutableFile(resolve(dir, `${id}.json`), Buffer.from(encode(manifest) + '\n')); return manifest;
}
export function listBatchIds(home) { try { return readdirSync(home, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => e.name).filter((id) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(id)); } catch (error) { if (error.code === 'ENOENT') return []; throw error; } }
