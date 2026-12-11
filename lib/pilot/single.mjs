import { DatabaseSync } from 'node:sqlite';
import { mkdir, readFile, lstat } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { root } from '../../scripts/common.mjs';
import { inspectPng } from '../files.mjs';
import { imageLimits } from './tasks.mjs';
import { writeImmutableFile } from './immutable-file.mjs';
import { ProbeLedger, runRealProbe, recoverProbeOperation } from './real-probe.mjs';
import { PilotLedger } from './ledger.mjs';
import { adoptProbe } from './adopt-probe.mjs';
import { screenInstructions } from './vision/contracts.mjs';
import { VisionCache, planCacheKey } from './vision/cache.mjs';
import { planSource } from './vision/planner.mjs';
import { reviewPair } from './vision/reviewer.mjs';
import { createVisionClient } from './vision/client.mjs';
import { VisionCallLedger, limitVisionClient } from './vision/session.mjs';
import { onceCalibrationStep } from './vision/closeout.mjs';

const canonical = (v) => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v;
const encode = (v) => JSON.stringify(canonical(v));
const hash = (v) => createHash('sha256').update(v).digest('hex');
const fail = (code) => { throw new Error(code); };
async function safeDirectory(path) { await mkdir(path, { recursive: true }); const info = await lstat(path); if (!info.isDirectory() || info.isSymbolicLink()) fail('UNSAFE_SINGLE_DIRECTORY'); }
async function database(home, create = false) {
  if (create) await safeDirectory(home);
  else {
    let info;
    try { info = await lstat(home); } catch (error) { if (error.code === 'ENOENT') fail('SINGLE_NOT_FOUND'); throw error; }
    if (!info.isDirectory() || info.isSymbolicLink()) fail('UNSAFE_SINGLE_DIRECTORY');
  }
  const path = resolve(home, 'single.sqlite');
  try { const info = await lstat(path); if (!info.isFile() || info.isSymbolicLink()) fail('UNSAFE_SINGLE_DATABASE'); } catch (e) { if (e.code !== 'ENOENT') throw e; if (!create) fail('SINGLE_NOT_FOUND'); }
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS contract(id INTEGER PRIMARY KEY CHECK(id=1),fingerprint TEXT NOT NULL,data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS approvals(operation_id TEXT PRIMARY KEY,stage TEXT NOT NULL UNIQUE,fingerprint TEXT NOT NULL,data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS stages(stage TEXT PRIMARY KEY,state TEXT NOT NULL,data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS lease(id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT,until_ms INTEGER NOT NULL DEFAULT 0); INSERT OR IGNORE INTO lease(id) VALUES(1);');
  return db;
}
function tx(db, fn) { db.exec('BEGIN IMMEDIATE'); try { const value = fn(); db.exec('COMMIT'); return value; } catch (e) { db.exec('ROLLBACK'); throw e; } }
function contract(db) { const row = db.prepare('SELECT * FROM contract WHERE id=1').get(); if (!row || hash(row.data) !== row.fingerprint) fail('SINGLE_CONTRACT_CONFLICT'); return { fingerprint: row.fingerprint, value: JSON.parse(row.data) }; }
function stage(db, name) { const row = db.prepare('SELECT * FROM stages WHERE stage=?').get(name); return row ? { state: row.state, result: JSON.parse(row.data) } : { state: 'ready', result: null }; }
function validatePolicy(policy, source) {
  if (!policy || !source || !Array.isArray(policy.categories) || policy.batch_permitted !== false || policy.training_eligible !== false || policy.auto_approve_permitted !== false || !policy.categories.includes(source.category) || policy.maxGenerationRequests !== 1 || policy.maxReviewRequests !== 1 || policy.maxPlanRequests !== 2) fail('INVALID_SINGLE_POLICY');
  if (policy.planVariants !== undefined && (!Number.isInteger(policy.planVariants) || policy.planVariants < 0 || policy.planVariants > 4)) fail('INVALID_SINGLE_POLICY');
  if (policy.planPromptVersion !== undefined && (typeof policy.planPromptVersion !== 'string' || !/^[A-Za-z0-9._-]{1,50}$/.test(policy.planPromptVersion))) fail('INVALID_SINGLE_POLICY');
}
export async function bindSingleGroup(home, source, collection, { adoptCalibration = false } = {}) {
  await safeDirectory(home); const path = resolve(home, 'groups.sqlite');
  try { if ((await lstat(path)).isSymbolicLink()) fail('SOURCE_GROUP_CONFLICT'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS groups(id TEXT PRIMARY KEY,collection TEXT NOT NULL); CREATE TABLE IF NOT EXISTS hashes(sha TEXT PRIMARY KEY,group_id TEXT NOT NULL);');
    tx(db, () => {
      const group = db.prepare('SELECT collection FROM groups WHERE id=?').get(source.source_group_id); const prior = db.prepare('SELECT group_id FROM hashes WHERE sha=?').get(source.sha256);
      if (group && group.collection !== collection) {
        if (!(adoptCalibration && group.collection === 'calibration' && collection === 'unassigned')) fail('SOURCE_GROUP_CONFLICT');
        db.prepare('UPDATE groups SET collection=? WHERE id=?').run(collection, source.source_group_id);
      }
      if (prior && prior.group_id !== source.source_group_id) fail('SOURCE_GROUP_CONFLICT');
      db.prepare('INSERT OR IGNORE INTO groups VALUES(?,?)').run(source.source_group_id, collection); db.prepare('INSERT OR IGNORE INTO hashes VALUES(?,?)').run(source.sha256, source.source_group_id);
    });
  } finally { db.close(); }
}
export async function retrySingleReview({ home, review = null, transport = null, env = process.env, operationId, reason, confirm = false, controlHome = null, stageBudget = null }) {
  if (confirm !== true) fail('REVIEW_RETRY_CONFIRMATION_REQUIRED');
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(operationId ?? '') || typeof reason !== 'string' || !reason.trim() || reason.length > 2000) fail('INVALID_REVIEW_RETRY');
  const db = await database(home); let owner; let timer;
  try {
    const bound = contract(db); const c = bound.value; const current = stage(db, 'review');
    if (current.state === 'reviewed') return current.result;
    if (!['review_unknown', 'unknown'].includes(current.state)) fail('REVIEW_NOT_RETRYABLE');
    const generated = stage(db, 'generate'); if (generated.state !== 'stored') fail('SINGLE_NOT_GENERATED');
    owner = tx(db, () => { const lease = db.prepare('SELECT * FROM lease WHERE id=1').get(); if (lease.owner && lease.until_ms > Date.now()) fail('SINGLE_BUSY'); const token = randomUUID(); db.prepare('UPDATE lease SET owner=?,until_ms=? WHERE id=1').run(token, Date.now() + 60000); return token; });
    const assertLease = () => { const lease = db.prepare('SELECT * FROM lease WHERE id=1').get(); if (lease.owner !== owner || lease.until_ms <= Date.now()) fail('SINGLE_LEASE_LOST'); };
    timer = setInterval(() => { try { assertLease(); db.prepare('UPDATE lease SET until_ms=? WHERE id=1 AND owner=?').run(Date.now() + 60000, owner); } catch {} }, 10000);
    const bytes = await readFile(resolve(root, c.source.path)); if (inspectPng(bytes, imageLimits).sha256 !== c.source.sha256) fail('SINGLE_SOURCE_CONFLICT');
    const ledger = new PilotLedger(resolve(home, 'ledger.sqlite')); let artifact;
    try { artifact = ledger.artifact(generated.result.artifact_id); } finally { ledger.close(); }
    const output = await readFile(resolve(home, artifact.path)); if (inspectPng(output, imageLimits).sha256 !== artifact.sha256) fail('SINGLE_OUTPUT_CONFLICT');
    const prior = current.result; let value;
    if (review) value = await review({ sourceBytes: bytes, resultBytes: output, instruction: c.instruction, rule: c.rule });
    else {
      if (!env.VISION_API_KEY) fail('API_KEY_REQUIRED');
      const calls = new VisionCallLedger(resolve(home, `review-retry-${randomUUID()}.sqlite`), { budget: stageBudget });
      try {
        const config = { baseUrl: c.generation.baseUrl, model: c.visionModel, maxRequests: 1 };
        const client = limitVisionClient({ ledger: calls, config, kind: 'review', client: createVisionClient({ ...config, apiKey: env.VISION_API_KEY, transport, controlHome }) });
        value = await reviewPair({ client, model: c.visionModel, promptVersion: 'single-v1', sourceBytes: bytes, resultBytes: output, instruction: c.instruction, rule: c.rule });
      } finally { calls.close(); }
    }
    const checked = { ...value, prior_review: prior, review_retry: { operation_id: operationId, reason, at: new Date().toISOString() } };
    tx(db, () => { assertLease(); db.prepare('INSERT OR REPLACE INTO stages VALUES(?,?,?)').run('review', value?.reason_code === 'REVIEW_CALL_FAILED' ? 'review_unknown' : 'reviewed', JSON.stringify(checked)); });
    return checked;
  } finally { clearInterval(timer); if (owner) db.prepare('UPDATE lease SET owner=NULL,until_ms=0 WHERE id=1 AND owner=?').run(owner); db.close(); }
}
export async function createSingleTask({ home, directory = home, sourceBytes, source, instruction = null, collection = 'unassigned', policy, generation, rule, groupHome = resolve(root, 'runtime-data/single-groups'), parentPlan = null, operationId = null, quotaApproval = null }) {
  validatePolicy(policy, source); const metadata = inspectPng(sourceBytes, imageLimits);
  if (operationId !== null && (typeof operationId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(operationId))) fail('INVALID_PROBE_OPERATION');
  if (quotaApproval !== null && (typeof quotaApproval !== 'object' || Array.isArray(quotaApproval))) fail('QUOTA_EXTENSION_INVALID');
  if (metadata.sha256 !== source.sha256 || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(source.id ?? '') || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(source.source_group_id ?? '') || !['calibration', 'unassigned'].includes(collection)) fail('SINGLE_SOURCE_CONFLICT');
  if (instruction !== null) { const screened = screenInstructions({ preserve: rule.required_preserves, instructions: [instruction] }); if (!screened.ok) fail(screened.code); }
  await bindSingleGroup(groupHome, source, collection); await safeDirectory(directory);
  const sourcePath = relative(root, resolve(directory, 'single-source.png')).split('\\').join('/');
  if (!sourcePath || sourcePath.startsWith('..') || isAbsolute(sourcePath)) fail('SOURCE_PATH_NOT_ALLOWED');
  await writeImmutableFile(resolve(directory, 'single-source.png'), sourceBytes);
  const runKey = hash(resolve(directory)).slice(0, 24);
  const value = { version: policy.version, source: { id: source.id, sha256: source.sha256, group: source.source_group_id, category: source.category, path: sourcePath }, collection, instruction, rule, generation, visionModel: policy.visionModel, maxPlanRequests: 2, maxReviewRequests: 1, planVariants: policy.planVariants ?? 0, planPromptVersion: policy.planPromptVersion ?? 'single-v1', task_id: `single-${runKey}`, operation_id: operationId ?? `single-${runKey}`, quotaApproval, parentPlan, batch_permitted: false, training_eligible: false, auto_approve_permitted: false };
  const data = encode(value); const fingerprint = hash(data); const db = await database(directory, true);
  try { tx(db, () => { const prior = db.prepare('SELECT fingerprint FROM contract WHERE id=1').get(); if (prior && prior.fingerprint !== fingerprint) fail('SINGLE_CONTRACT_CONFLICT'); db.prepare('INSERT OR IGNORE INTO contract VALUES(1,?,?)').run(fingerprint, data); }); }
  finally { db.close(); }
  const ledger = new PilotLedger(resolve(directory, 'ledger.sqlite'));
  try { ledger.setMode('production'); ledger.configure({ maxRequests: 1, budgetMicros: 1, unitReserveMicros: 1 }); } finally { ledger.close(); }
  await writeImmutableFile(resolve(directory, 'single-contract.json'), Buffer.from(data + '\n'));
  return singleStatus(directory);
}
export async function selectSingleVariant({ home, directory, variantIndex, groupHome, operationId = null, quotaApproval = null }) {
  const current = await singleStatus(home); const planned = current.stages.plan;
  if (planned.state !== 'completed' || !Number.isSafeInteger(variantIndex) || !planned.result.variants?.[variantIndex]) fail('INVALID_PLAN_VARIANT');
  const c = current.contract;
  return createSingleTask({ directory, sourceBytes: await readFile(resolve(root, c.source.path)), source: { id: c.source.id, sha256: c.source.sha256, source_group_id: c.source.group, category: c.source.category }, instruction: planned.result.variants[variantIndex].instruction, collection: c.collection, policy: { version: c.version, categories: [c.source.category], visionModel: c.visionModel, maxGenerationRequests: 1, maxReviewRequests: 1, maxPlanRequests: 2, planVariants: c.planVariants, planPromptVersion: c.planPromptVersion, batch_permitted: false, training_eligible: false, auto_approve_permitted: false }, generation: c.generation, rule: c.rule, groupHome, parentPlan: { fingerprint: current.fingerprint, cache_key: planned.result.cache_key, variantIndex }, operationId, quotaApproval });
}
export async function singleQuota(probeHome, limit) {
  const path = resolve(probeHome, 'requests.sqlite');
  try { const info = await lstat(path); if (!info.isFile() || info.isSymbolicLink()) fail('UNSAFE_PROBE_DATABASE'); } catch (error) { if (error.code === 'ENOENT') return { baseLimit: limit, cumulativeReserved: 0, remainingForNewOperations: limit }; throw error; }
  const db = new DatabaseSync(path, { readOnly: true });
  try { db.exec('PRAGMA busy_timeout=5000'); const count = db.prepare('SELECT COUNT(*) c FROM requests').get().c; return { baseLimit: limit, cumulativeReserved: count, remainingForNewOperations: Math.max(0, limit - count), extensionsNotReusable: true }; } finally { db.close(); }
}
export async function singleStatus(home) {
  const db = await database(home);
  try {
    const { fingerprint, value } = contract(db); const lease = db.prepare('SELECT * FROM lease WHERE id=1').get();
    return { fingerprint, contract: value, stages: Object.fromEntries(['plan', 'generate', 'review'].map((name) => [name, stage(db, name)])), approvals: db.prepare('SELECT stage,data FROM approvals').all().map((row) => ({ stage: row.stage, ...JSON.parse(row.data) })), active: Boolean(lease.owner && lease.until_ms > Date.now()), paused: stage(db, 'pause').state === 'paused', budget_unit: 'requests_not_currency', batch_permitted: false, training_eligible: false, auto_approve_permitted: false };
  } finally { db.close(); }
}
export async function approveSingle({ home, stage: name, fingerprint, actor, reason, operationId, confirmUpload = false }) {
  if (!['plan', 'generate', 'review'].includes(name) || typeof actor !== 'string' || !actor.trim() || actor.length > 100 || typeof reason !== 'string' || !reason.trim() || reason.length > 2000 || !/^[A-Za-z0-9_-]{1,100}$/.test(operationId ?? '') || confirmUpload !== true) fail('INVALID_SINGLE_APPROVAL');
  const db = await database(home);
  try { return tx(db, () => {
    const bound = contract(db); if (bound.fingerprint !== fingerprint) fail('FINGERPRINT_CONFLICT');
    if (name !== 'plan' && !bound.value.instruction || name === 'plan' && bound.value.instruction) fail('SINGLE_STAGE_CONFLICT');
    if (name === 'review' && stage(db, 'generate').state !== 'stored') fail('SINGLE_NOT_GENERATED');
    const data = { fingerprint, actor, reason, operationId, confirmUpload: true, maxRequests: name === 'plan' ? 2 : 1 };
    const prior = db.prepare('SELECT data FROM approvals WHERE stage=? OR operation_id=?').get(name, operationId);
    if (prior) { if (prior.data !== encode(data)) fail('APPROVAL_CONFLICT'); return data; }
    db.prepare('INSERT INTO approvals VALUES(?,?,?,?)').run(operationId, name, fingerprint, encode(data)); return data;
  }); } finally { db.close(); }
}
export async function pauseSingle(home, paused = true) { const db = await database(home); try { db.prepare('INSERT OR REPLACE INTO stages VALUES(?,?,?)').run('pause', paused ? 'paused' : 'ready', '{}'); } finally { db.close(); } }
export async function executeSingle({ home, stage: name, transport, env = process.env, probeHome = resolve(root, 'runtime-data/pilot-real'), controlHome = probeHome, planningHome = resolve(probeHome, 'single-planning'), checkpoint = () => {}, stageBudget = null }) {
  if (!['plan', 'generate', 'review'].includes(name)) fail('INVALID_SINGLE_STAGE');
  const db = await database(home); let owner; let timer;
  try {
    const bound = contract(db); const c = bound.value; const previous = stage(db, name);
    if (previous.state === 'blocked') return previous.result;
    if (['completed', 'stored', 'reviewed'].includes(previous.state)) {
      const bytes = await readFile(resolve(root, c.source.path)); if (inspectPng(bytes, imageLimits).sha256 !== c.source.sha256) fail('SINGLE_SOURCE_CONFLICT');
      if (name !== 'plan') {
        const ledger = new PilotLedger(resolve(home, 'ledger.sqlite'));
        try { const generated = stage(db, 'generate').result; const artifact = ledger.artifact(generated.artifact_id); if (inspectPng(await readFile(resolve(home, artifact.path)), imageLimits).sha256 !== artifact.sha256) fail('SINGLE_OUTPUT_CONFLICT'); } finally { ledger.close(); }
      }
      return previous.result;
    }
    if (!db.prepare('SELECT 1 FROM approvals WHERE stage=? AND fingerprint=?').get(name, bound.fingerprint)) fail('APPROVAL_REQUIRED');
    if (stage(db, 'pause').state === 'paused') fail('RUN_PAUSED');
    owner = tx(db, () => { const lease = db.prepare('SELECT * FROM lease WHERE id=1').get(); if (lease.owner && lease.until_ms > Date.now()) fail('SINGLE_BUSY'); const token = randomUUID(); db.prepare('UPDATE lease SET owner=?,until_ms=? WHERE id=1').run(token, Date.now() + 60000); return token; });
    const assertLease = () => { const lease = db.prepare('SELECT * FROM lease WHERE id=1').get(); if (lease.owner !== owner || lease.until_ms <= Date.now()) fail('SINGLE_LEASE_LOST'); };
    const save = (state, result) => tx(db, () => { assertLease(); db.prepare('INSERT OR REPLACE INTO stages VALUES(?,?,?)').run(name, state, encode(result)); });
    timer = setInterval(() => { try { assertLease(); db.prepare('UPDATE lease SET until_ms=? WHERE id=1 AND owner=?').run(Date.now() + 60000, owner); } catch {} }, 10000);
    const bytes = await readFile(resolve(root, c.source.path)); if (inspectPng(bytes, imageLimits).sha256 !== c.source.sha256) fail('SINGLE_SOURCE_CONFLICT');
    if (name === 'generate') {
      if (!c.instruction) fail('SINGLE_STAGE_CONFLICT');
      const probes = new ProbeLedger(probeHome); let existing;
      try { existing = probes.operation(c.operation_id); } finally { probes.close(); }
      let generated;
      if (existing) {
        generated = await recoverProbeOperation({ home: probeHome, config: c.generation, operationId: c.operation_id, transport });
        if (!generated) { const value = { state: existing.state, code: 'PROVIDER_EVIDENCE_REQUIRED', operation_id: c.operation_id }; save('unknown', value); return value; }
      } else {
        if (previous.state !== 'ready') { const value = { state: 'unknown', code: 'INTERRUPTED_BEFORE_PROBE_MAPPING' }; save('unknown', value); return value; }
        if (!env.IMAGE_API_KEY) fail('API_KEY_REQUIRED');
        save('running', { operation_id: c.operation_id });
        try { generated = await runRealProbe({ home: probeHome, config: c.generation, apiKey: env.IMAGE_API_KEY, source: bytes, instruction: c.instruction, operationId: c.operation_id, quotaApproval: c.quotaApproval ?? null, transport, stageBudget }); }
        catch (error) {
          if (error.message === 'BATCH_STAGE_CAP_REACHED') save('blocked', { state: 'blocked', code: error.message });
          if (error.request_sent === false && error.acceptance === 'not_accepted') save('blocked', { state: 'blocked', code: error.message, request_sent: false });
          throw error;
        }
      }
      if (!generated.ok || generated.state !== 'stored') { save(generated.state, generated); return generated; }
      assertLease(); await checkpoint({ phase: 'probe_stored' });
      const ledger = new PilotLedger(resolve(home, 'ledger.sqlite'));
      let adopted;
      try {
        const task = { task_id: c.task_id, source_id: c.source.id, source_group_id: c.source.group, split: c.collection, source_path: c.source.path, source_sha256: c.source.sha256, scenario_id: c.rule.id, variant_index: 0, instruction: c.instruction, preserve_attributes: c.rule.required_preserves ?? [], rights: { external_upload_authorized: true, training_use_authorized: false }, simulation_fixture: false };
        adopted = await adoptProbe({ directory: home, ledger, probeDirectory: generated.workspace, task, maxRequests: 1, contractSha256: bound.fingerprint, ruleVersion: c.rule.version });
      } finally { ledger.close(); }
      const result = { ...adopted, state: 'stored', operation_id: c.operation_id, usage: generated.usage ?? null, currency: null, actual_cost: null }; save('stored', result); return result;
    }
    if (name === 'review' && stage(db, 'generate').state !== 'stored') fail('SINGLE_NOT_GENERATED');
    if (name === 'plan' && c.instruction) fail('SINGLE_STAGE_CONFLICT');
    if (previous.state === 'running' || previous.state === 'unknown') { const result = { state: 'unknown', code: 'VISION_EVIDENCE_REQUIRED' }; save('unknown', result); return result; }
    if (!env.VISION_API_KEY) fail('API_KEY_REQUIRED');
    let planHome = home;
    if (name === 'plan') {
      const key = planCacheKey({ sourceSha256: c.source.sha256, scenario: c.rule.id, model: c.visionModel, promptVersion: c.planPromptVersion, rule: c.rule, providerId: c.generation.baseUrl });
      await safeDirectory(planningHome); planHome = resolve(planningHome, key); await safeDirectory(planHome);
    }
    const calls = new VisionCallLedger(resolve(name === 'plan' ? planHome : home, `${name}-calls.sqlite`), { budget: stageBudget }); const cache = new VisionCache(resolve(planHome, 'plans.sqlite'));
    try {
      const config = { baseUrl: c.generation.baseUrl, model: c.visionModel, maxRequests: name === 'plan' ? 2 : 1 };
      const client = limitVisionClient({ ledger: calls, config, kind: name === 'plan' ? 'plan' : 'review', client: createVisionClient({ ...config, apiKey: env.VISION_API_KEY, transport, controlHome }) });
      save('running', {});
      if (name === 'plan') {
        let step;
        try { step = await onceCalibrationStep({ home: planHome, policy: { sourceSha256: c.source.sha256, model: c.visionModel, baseUrl: c.generation.baseUrl, rule: c.rule, promptVersion: c.planPromptVersion }, step: 'plan', run: () => planSource({ client, cache, model: c.visionModel, promptVersion: c.planPromptVersion, variantsRequired: c.planVariants, scenario: c.rule.id, sourceSha256: c.source.sha256, sourceBytes: bytes, rule: c.rule, providerId: c.generation.baseUrl }) }); }
        catch (error) { if (error.message === 'BATCH_STAGE_CAP_REACHED') save('blocked', { state: 'blocked', code: error.message }); throw error; }
        const result = step.state === 'completed' ? step.value : { status: 'needs_human', code: 'PLANNING_EVIDENCE_REQUIRED', variants: [] };
        save(result.status === 'planned' ? 'completed' : 'needs_human', result); return result;
      }
      const generated = stage(db, 'generate'); if (generated.state !== 'stored') fail('SINGLE_NOT_GENERATED');
      const ledger = new PilotLedger(resolve(home, 'ledger.sqlite')); let artifact;
      try { artifact = ledger.artifact(generated.result.artifact_id); } finally { ledger.close(); }
      const output = await readFile(resolve(home, artifact.path)); if (inspectPng(output, imageLimits).sha256 !== artifact.sha256) fail('SINGLE_OUTPUT_CONFLICT');
      let result;
      try { result = await reviewPair({ client, model: c.visionModel, promptVersion: 'single-v1', sourceBytes: bytes, resultBytes: output, instruction: c.instruction, rule: c.rule }); }
      catch (error) { if (error.message === 'BATCH_STAGE_CAP_REACHED') save('blocked', { state: 'blocked', code: error.message }); throw error; }
      save(result.reason_code === 'REVIEW_CALL_FAILED' ? 'review_unknown' : 'reviewed', result); return result;
    } finally { calls.close(); cache.close(); }
  } finally { clearInterval(timer); if (owner) db.prepare('UPDATE lease SET owner=NULL,until_ms=0 WHERE id=1 AND owner=?').run(owner); db.close(); }
}
