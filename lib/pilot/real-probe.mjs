import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, lstatSync, readdirSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, stat, link, lstat } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { root } from '../../scripts/common.mjs';
import { inspectPng } from '../files.mjs';
import { imageLimits } from './tasks.mjs';
import { buildEditRequest } from './providers/openai-images.mjs';
import { parseImageResponse, retryAfterMs } from './providers/images-protocol.mjs';
import { publishImage } from './publication.mjs';
import { ProviderControl } from './provider-control.mjs';
import { writeImmutableFile } from './immutable-file.mjs';
import { evaluateProductionGate } from './providers/production-gate.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const writeNew = (path, value) => writeImmutableFile(path, value, { conflict: 'PROBE_RECOVERY_CONFLICT' });
function safeDirectory(path) { mkdirSync(path, { recursive: true }); const info = lstatSync(path); if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('UNSAFE_PROBE_DIRECTORY'); }

export class ProbeLedger {
  #db; home;
  constructor(home, { budget = null } = {}) {
    this.home = resolve(home); this.budget = budget; safeDirectory(this.home);
    const path = resolve(this.home, 'requests.sqlite');
    try { if (lstatSync(path).isSymbolicLink()) throw new Error('UNSAFE_PROBE_DATABASE'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS policy(id INTEGER PRIMARY KEY CHECK(id=1),fingerprint TEXT NOT NULL,max_requests INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY,state TEXT NOT NULL,data TEXT NOT NULL,created_at INTEGER NOT NULL);');
      this.#db.exec('CREATE TABLE IF NOT EXISTS operations(operation_id TEXT PRIMARY KEY,request_id TEXT NOT NULL UNIQUE REFERENCES requests(id)); CREATE TABLE IF NOT EXISTS quota_extensions(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,additional_requests INTEGER NOT NULL,data TEXT NOT NULL,created_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS quota_uses(request_id TEXT PRIMARY KEY,extension_id TEXT NOT NULL);');
      this.#db.exec('CREATE TABLE IF NOT EXISTS recovery_jobs(request_id TEXT PRIMARY KEY REFERENCES requests(id),fingerprint TEXT NOT NULL,data TEXT NOT NULL,owner TEXT,lease_until INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS probe_events(operation_id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,request_id TEXT NOT NULL,kind TEXT NOT NULL,input TEXT NOT NULL,result TEXT NOT NULL,created_at INTEGER NOT NULL);');
      this.#db.exec('CREATE TABLE IF NOT EXISTS probe_output_receipts(request_id TEXT PRIMARY KEY REFERENCES requests(id),sha256 TEXT NOT NULL,bytes INTEGER NOT NULL);');
      this.#tx(() => {
        for (const entry of readdirSync(this.home, { withFileTypes: true })) {
          if (!entry.name.startsWith('probe-')) continue;
          if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error('UNSAFE_PROBE_DIRECTORY');
          this.#db.prepare("INSERT OR IGNORE INTO requests VALUES(?,'unknown',?,?)").run(entry.name, JSON.stringify({ imported_legacy: true }), Date.now());
        }
      });
    } catch (error) { this.#db.close(); throw error; }
  }
  #tx(fn) { this.#db.exec('BEGIN IMMEDIATE'); try { const result = fn(); this.#db.exec('COMMIT'); return result; } catch (error) { this.#db.exec('ROLLBACK'); throw error; } }
  count() { return this.#db.prepare('SELECT COUNT(*) c FROM requests').get().c; }
  rows() { return this.#db.prepare('SELECT id,state,data FROM requests ORDER BY created_at,id').all(); }
  operation(id) { return this.#db.prepare('SELECT r.* FROM operations o JOIN requests r ON r.id=o.request_id WHERE o.operation_id=?').get(id) ?? null; }
  quotaExtensions() { return this.#db.prepare('SELECT id,additional_requests,data FROM quota_extensions ORDER BY created_at,id').all(); }
  reserve(config, operationId = null, quotaApproval = null) {
    const fingerprint = sha(JSON.stringify({ baseUrl: config.baseUrl, model: config.model, maxRequests: config.maxRequests, budgetMode: config.budgetMode, allowedHosts: [...config.allowedHosts].sort() }));
    return this.#tx(() => {
      if (operationId !== null && (typeof operationId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(operationId))) throw new Error('INVALID_PROBE_OPERATION');
      if (operationId && this.operation(operationId)) throw new Error('PROBE_OPERATION_EXISTS');
      const prior = this.#db.prepare('SELECT * FROM policy WHERE id=1').get();
      if (prior && prior.fingerprint !== fingerprint) throw new Error('PROBE_CONFIG_CHANGED');
      let extension = null;
      if (this.count() >= config.maxRequests) {
        const grant = quotaApproval;
        if (!grant) throw new Error('REQUEST_CAP_REACHED');
        if (grant.approved !== true || !/^[A-Za-z0-9_-]{1,100}$/.test(grant.id ?? '') || grant.previousLimit !== config.maxRequests || !Number.isSafeInteger(grant.additionalRequests) || grant.additionalRequests < 1 || grant.additionalRequests > 10 || !Array.isArray(grant.operationIds) || grant.operationIds.length !== grant.additionalRequests || new Set(grant.operationIds).size !== grant.operationIds.length || !grant.operationIds.includes(operationId) || typeof grant.evidenceRef !== 'string' || !grant.evidenceRef.trim()) throw new Error('QUOTA_EXTENSION_INVALID');
        const fp = sha(JSON.stringify({ id: grant.id, previousLimit: grant.previousLimit, additionalRequests: grant.additionalRequests, operationIds: [...grant.operationIds].sort(), evidenceRef: grant.evidenceRef }));
        const previous = this.#db.prepare('SELECT fingerprint FROM quota_extensions WHERE id=?').get(grant.id);
        if (previous && previous.fingerprint !== fp) throw new Error('QUOTA_EXTENSION_CONFLICT');
        if (!previous) this.#db.prepare('INSERT INTO quota_extensions VALUES(?,?,?,?,?)').run(grant.id, fp, grant.additionalRequests, JSON.stringify(grant), Date.now());
        const uses = this.#db.prepare('SELECT COUNT(*) c FROM quota_uses WHERE extension_id=?').get(grant.id).c;
        if (uses >= grant.additionalRequests) throw new Error('REQUEST_CAP_REACHED');
        extension = grant.id;
      }
      this.budget?.reserve('generation');
      if (!prior) this.#db.prepare('INSERT INTO policy VALUES(1,?,?)').run(fingerprint, config.maxRequests);
      const id = `probe-${randomUUID()}`;
      this.#db.prepare("INSERT INTO requests VALUES(?,'submitting','{}',?)").run(id, Date.now());
      if (operationId) this.#db.prepare('INSERT INTO operations VALUES(?,?)').run(operationId, id);
      if (extension) this.#db.prepare('INSERT INTO quota_uses VALUES(?,?)').run(id, extension);
      return id;
    });
  }
  finish(id, result) { const update = this.#db.prepare("UPDATE requests SET state=?,data=? WHERE id=? AND state='submitting'").run(result.state, JSON.stringify(result), id); if (!update.changes) throw new Error('PROBE_STATE_CONFLICT'); }
  request(id) { const row = this.#db.prepare('SELECT * FROM requests WHERE id=?').get(id); if (!row) throw new Error('PROBE_NOT_FOUND'); return { ...row, result: JSON.parse(row.data) }; }
  saveRecovery(id, data) {
    const encoded = JSON.stringify(data); const fingerprint = sha(encoded);
    this.#tx(() => {
      this.request(id); const prior = this.#db.prepare('SELECT fingerprint FROM recovery_jobs WHERE request_id=?').get(id);
      if (prior && prior.fingerprint !== fingerprint) throw new Error('PROBE_RECOVERY_CONFLICT');
      this.#db.prepare('INSERT OR IGNORE INTO recovery_jobs(request_id,fingerprint,data) VALUES(?,?,?)').run(id, fingerprint, encoded);
    });
  }
  attachRecovery(id, data, { actor, reason, evidenceRef, operationId }) {
    for (const value of [actor, reason, evidenceRef, operationId]) if (typeof value !== 'string' || !value.trim() || value.length > 2000) throw new Error('EVIDENCE_REQUIRED');
    parseImageResponse(data.response);
    const input = { actor, reason, evidenceRef, operationId, recovery_sha256: sha(JSON.stringify(data)) }; const fingerprint = sha(JSON.stringify(input));
    return this.#tx(() => {
      const previous = this.#db.prepare('SELECT fingerprint FROM probe_events WHERE operation_id=?').get(operationId);
      if (previous) { if (previous.fingerprint !== fingerprint) throw new Error('OPERATION_CONFLICT'); return; }
      const row = this.request(id); const result = row.result;
      if (!['unknown', 'accepted', 'download_failed'].includes(row.state) || result.model !== data.model || result.source_sha256 !== data.source_sha256 || result.instruction !== data.instruction) throw new Error('PROBE_RECOVERY_CONFLICT');
      const prior = this.#db.prepare('SELECT fingerprint FROM recovery_jobs WHERE request_id=?').get(id); if (prior && prior.fingerprint !== input.recovery_sha256) throw new Error('PROBE_RECOVERY_CONFLICT');
      this.#db.prepare('INSERT OR IGNORE INTO recovery_jobs(request_id,fingerprint,data) VALUES(?,?,?)').run(id, input.recovery_sha256, JSON.stringify(data));
      this.#db.prepare('INSERT INTO probe_events VALUES(?,?,?,?,?,?,?)').run(operationId, fingerprint, id, 'attach_result', JSON.stringify(input), '{}', Date.now());
    });
  }
  recovery(id) { const row = this.#db.prepare('SELECT * FROM recovery_jobs WHERE request_id=?').get(id); if (!row || sha(row.data) !== row.fingerprint) throw new Error('PROBE_RECOVERY_UNAVAILABLE'); return JSON.parse(row.data); }
  acquireRecovery(id) {
    return this.#tx(() => {
      const state = this.request(id).state;
      if (!['submitting', 'unknown', 'download_failed', 'accepted'].includes(state)) throw new Error('PROBE_STATE_CONFLICT');
      const row = this.#db.prepare('SELECT * FROM recovery_jobs WHERE request_id=?').get(id); if (!row) throw new Error('PROBE_RECOVERY_UNAVAILABLE');
      if (row.owner && row.lease_until > Date.now()) throw new Error('PROBE_RECOVERY_BUSY');
      const owner = randomUUID(); this.#db.prepare('UPDATE recovery_jobs SET owner=?,lease_until=? WHERE request_id=?').run(owner, Date.now() + 60000, id); return owner;
    });
  }
  outputReceipt(id) { return this.#db.prepare('SELECT sha256,bytes FROM probe_output_receipts WHERE request_id=?').get(id) ?? null; }
  recordOutput(id, owner, metadata) {
    this.assertRecovery(id, owner); const prior = this.outputReceipt(id);
    if (prior && (prior.sha256 !== metadata.sha256 || prior.bytes !== metadata.bytes)) throw new Error('PROBE_RECOVERY_CONFLICT');
    this.#db.prepare('INSERT OR IGNORE INTO probe_output_receipts VALUES(?,?,?)').run(id, metadata.sha256, metadata.bytes);
  }
  assertRecovery(id, owner) { const row = this.#db.prepare('SELECT owner,lease_until FROM recovery_jobs WHERE request_id=?').get(id); if (!row || row.owner !== owner || row.lease_until <= Date.now()) throw new Error('PROBE_LEASE_LOST'); }
  heartbeatRecovery(id, owner) { this.assertRecovery(id, owner); this.#db.prepare('UPDATE recovery_jobs SET lease_until=? WHERE request_id=? AND owner=?').run(Date.now() + 60000, id, owner); }
  releaseRecovery(id, owner) { this.#db.prepare('UPDATE recovery_jobs SET owner=NULL,lease_until=0 WHERE request_id=? AND owner=?').run(id, owner); }
  completeRecovery(id, owner, result) {
    return this.#tx(() => {
      this.assertRecovery(id, owner); const current = this.request(id);
      if (!['submitting', 'unknown', 'download_failed', 'accepted'].includes(current.state)) throw new Error('PROBE_STATE_CONFLICT');
      this.#db.prepare('UPDATE requests SET state=?,data=? WHERE id=?').run(result.state, JSON.stringify(result), id);
      this.#db.prepare('INSERT INTO probe_events VALUES(?,?,?,?,?,?,?)').run(`recovery-${randomUUID()}`, sha(JSON.stringify(result)), id, 'recovery', '{}', JSON.stringify(result), Date.now());
      return result;
    });
  }
  reconcile(input) {
    for (const key of ['operationId', 'probeId', 'actor', 'reason', 'evidenceRef']) if (typeof input[key] !== 'string' || !input[key].trim() || input[key].length > 2000) throw new Error(key === 'evidenceRef' ? 'EVIDENCE_REQUIRED' : 'INVALID_RECONCILIATION');
    if (!['accepted', 'not_accepted', 'unknown'].includes(input.conclusion)) throw new Error('INVALID_CONCLUSION');
    const fingerprint = sha(JSON.stringify(input));
    return this.#tx(() => {
      const prior = this.#db.prepare('SELECT fingerprint,result FROM probe_events WHERE operation_id=?').get(input.operationId);
      if (prior) { if (prior.fingerprint !== fingerprint) throw new Error('OPERATION_CONFLICT'); return JSON.parse(prior.result); }
      const row = this.request(input.probeId);
      if (input.expectedState !== 'unknown' || row.state !== 'unknown') throw new Error('PROBE_STATE_CONFLICT');
      const job = this.#db.prepare('SELECT owner,lease_until FROM recovery_jobs WHERE request_id=?').get(input.probeId);
      if (job?.owner && job.lease_until > Date.now()) throw new Error('PROBE_RECOVERY_BUSY');
      const state = input.conclusion === 'not_accepted' ? 'not_sent' : input.conclusion === 'accepted' ? 'accepted' : 'unknown';
      const result = { ...row.result, state, ok: false, reconciliation: { conclusion: input.conclusion, evidence_ref: input.evidenceRef, operation_id: input.operationId }, training_eligible: false };
      this.#db.prepare('UPDATE requests SET state=?,data=? WHERE id=?').run(state, JSON.stringify(result), input.probeId);
      this.#db.prepare('INSERT INTO probe_events VALUES(?,?,?,?,?,?,?)').run(input.operationId, fingerprint, input.probeId, 'reconcile', JSON.stringify(input), JSON.stringify(result), Date.now()); return result;
    });
  }
  close() { this.#db.close(); }
}

export function classifyProbeFailure({ status, bytes }) {
  let message = '';
  try { const body = JSON.parse(Buffer.from(bytes).subarray(0, 65536).toString('utf8')); if (typeof body.error?.message === 'string') message = body.error.message; else if (typeof body.message === 'string') message = body.message; } catch {}
  let diagnosis = 'UNCLASSIFIED_UPSTREAM_ERROR';
  if (/no available channel|无可用渠道|没有可用渠道|无可用通道/i.test(message)) diagnosis = 'NO_AVAILABLE_CHANNEL';
  else if (/invalid.*(?:api.?key|token)|unauthorized|无效.*(?:密钥|令牌)/i.test(message)) diagnosis = 'AUTHENTICATION_REJECTED';
  else if (/invalid.*parameter|unsupported.*(?:parameter|quality|size)|参数.*(?:错误|不支持)/i.test(message)) diagnosis = 'REQUEST_PARAMETER_REJECTED';
  else if (/upstream.*unavailable|service unavailable|上游.*(?:异常|不可用)/i.test(message)) diagnosis = 'UPSTREAM_UNAVAILABLE';
  return { ok: false, state: 'unknown', code: status === 429 ? 'RATE_LIMITED' : `SUBMIT_HTTP_${status}`, http_status: status, diagnosis };
}

export function parseProbeArgs(argv) {
  const options = {}; const allowed = new Set(['--config', '--source', '--resume', '--reconcile']);
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]; if (Object.hasOwn(options, key)) throw new Error('INVALID_ARGUMENT');
    if (key === '--confirm-real-call' || key === '--models-only') { options[key] = true; continue; }
    if (!allowed.has(key) || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('INVALID_ARGUMENT');
    options[key] = argv[++i];
  }
  return options;
}
export async function readProbeSource(value) {
  let path;
  if (!value) { const names = (await readdir(resolve(root, 'examples/images'))).filter((name) => name.endsWith('.png')).sort(); path = resolve(root, 'examples/images', names[0] ?? ''); }
  else path = resolve(root, value);
  const roots = ['examples/images', 'runtime-data/pilot-inputs'].map((name) => resolve(root, name));
  const within = (base, target) => { const rel = relative(base, target); return rel && !rel.startsWith('..') && !isAbsolute(rel); };
  const base = roots.find((candidate) => within(candidate, path));
  if (!base) throw new Error('SOURCE_PATH_NOT_ALLOWED');
  const [actualBase, actualPath] = await Promise.all([realpath(base), realpath(path)]);
  if (!within(actualBase, actualPath)) throw new Error('SOURCE_PATH_NOT_ALLOWED');
  const info = await stat(actualPath); if (!info.isFile() || info.size > imageLimits.max_input_bytes) throw new Error('SOURCE_TOO_LARGE');
  const bytes = await readFile(actualPath); inspectPng(bytes, imageLimits); return bytes;
}

async function publishProbeOutput({ workspace, id, output, assertLease }) {
  const published = await publishImage({ directory: workspace, attemptId: id, bytes: output, assertLease });
  assertLease();
  try { await link(resolve(workspace, published.path), resolve(workspace, 'output.png')); }
  catch (error) { if (error.code !== 'EEXIST') throw error; const info = await lstat(resolve(workspace, 'output.png')); if (!info.isFile() || info.isSymbolicLink() || sha(await readFile(resolve(workspace, 'output.png'))) !== published.sha256) throw new Error('OUTPUT_CONFLICT'); }
  assertLease(); return published;
}
export async function withProviderControl({ home, baseUrl, action }) {
  safeDirectory(home);
  const controlPath = resolve(home, 'provider-control.sqlite');
  try { if (lstatSync(controlPath).isSymbolicLink()) throw new Error('UNSAFE_PROBE_DATABASE'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const control = new ProviderControl(controlPath, { accountId: `account-${sha(new URL(baseUrl).origin).slice(0, 24)}`, capacity: 2, refillPerMs: 1 / 1000 });
  try {
    while (true) { const gate = control.takeSubmission(); if (gate.ok) break; if (!Number.isFinite(gate.waitMs) || gate.waitMs <= 0) throw new Error('PROVIDER_WAIT_INVALID'); await new Promise((done) => setTimeout(done, Math.min(gate.waitMs, 30000))); }
    return await action(control);
  } finally { control.close(); }
}
export async function recoverProbeOperation({ home, config, operationId, transport }) {
  try { await lstat(resolve(home, 'requests.sqlite')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const ledger = new ProbeLedger(home); let row;
  try { row = ledger.operation(operationId); } finally { ledger.close(); }
  if (!row || !['stored', 'accepted', 'download_failed', 'submitting', 'unknown'].includes(row.state)) return null;
  try { return await resumeRealProbe({ home, config, probeId: row.id, transport }); }
  catch (error) { if (error.message === 'PROBE_RECOVERY_UNAVAILABLE') return null; throw error; }
}
export async function resumeRealProbe({ home, config, probeId, transport, checkpoint = () => {} }) {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(probeId ?? '')) throw new Error('INVALID_PROBE_ID');
  const ledger = new ProbeLedger(home); let owner; let timer;
  try {
    const current = ledger.request(probeId); const workspace = resolve(home, probeId);
    if (current.state === 'stored') { const bytes = await readFile(resolve(workspace, 'output.png')); if (inspectPng(bytes, imageLimits).sha256 !== current.result.output_sha256) throw new Error('PROBE_HASH_MISMATCH'); return current.result; }
    const saved = ledger.recovery(probeId);
    if (saved.baseUrl !== config.baseUrl || saved.model !== config.model) throw new Error('PROBE_CONFIG_CHANGED');
    const source = await readFile(resolve(workspace, 'source.png'));
    if (inspectPng(source, imageLimits).sha256 !== saved.source_sha256) throw new Error('PROBE_HASH_MISMATCH');
    const parsed = parseImageResponse(saved.response); owner = ledger.acquireRecovery(probeId);
    timer = setInterval(() => { try { ledger.heartbeatRecovery(probeId, owner); } catch {} }, 10000);
    let output; const receipt = ledger.outputReceipt(probeId);
    if (receipt) {
      output = await readFile(resolve(workspace, 'output.png'));
      if (inspectPng(output, imageLimits).sha256 !== receipt.sha256) throw new Error('PROBE_HASH_MISMATCH');
    } else output = parsed.kind === 'base64' ? parsed.bytes : await transport.download(parsed.url);
    const metadata = await publishProbeOutput({ workspace, id: probeId, output, assertLease: () => ledger.assertRecovery(probeId, owner) });
    ledger.recordOutput(probeId, owner, metadata);
    await checkpoint({ phase: 'output_published' });
    const result = { ok: true, state: 'stored', code: null, probe_id: probeId, workspace, mode: 'production_probe', model: saved.model, instruction: saved.instruction, operation_id: saved.operation_id, source_sha256: saved.source_sha256, output_sha256: metadata.sha256, output_bytes: metadata.bytes, usage: parsed.usage, request_reserved: true, api_call_permitted: false, recovered: true, training_eligible: false };
    await writeRecoverySnapshot(workspace, result);
    return ledger.completeRecovery(probeId, owner, result);
  } finally { clearInterval(timer); if (owner) ledger.releaseRecovery(probeId, owner); ledger.close(); }
}
async function writeRecoverySnapshot(workspace, result) {
  await writeNew(resolve(workspace, 'recovered-result.json'), Buffer.from(JSON.stringify(result, null, 2) + '\n'));
}
export async function runRealProbe(options) {
  const gate = evaluateProductionGate({ config: options.config, env: { IMAGE_API_KEY: options.apiKey } }); if (!gate.ok) throw new Error(gate.code);
  if (options.config.source_upload_authorized !== true) throw new Error('UPLOAD_NOT_AUTHORIZED');
  inspectPng(options.source, imageLimits);
  return withProviderControl({ home: options.home, baseUrl: options.config.baseUrl, action: (control) => submitRealProbe({ ...options, control }) });
}
async function submitRealProbe({ home, config, apiKey, source, transport, control, instruction = '将背景改为纯灰色，保持主体的形状、颜色和位置不变。', operationId = null, quotaApproval = null, stageBudget = null }) {
  const gate = evaluateProductionGate({ config, env: { IMAGE_API_KEY: apiKey } }); if (!gate.ok) throw new Error(gate.code);
  if (config.source_upload_authorized !== true) throw new Error('UPLOAD_NOT_AUTHORIZED');
  inspectPng(source, imageLimits);
  const request = buildEditRequest({ baseUrl: config.baseUrl, model: config.model, instruction, source });
  const encoded = new Response(request.body); const body = Buffer.from(await encoded.arrayBuffer());
  const ledger = new ProbeLedger(home, { budget: stageBudget }); let id; let workspace; let result; let recoveryOwner; let recoveryTimer; let stage = 'prepare'; let responseMeta = { http_status: null }; const started = Date.now();
  try {
    id = ledger.reserve(config, operationId, quotaApproval); workspace = resolve(home, id); await mkdir(workspace);
    await writeNew(resolve(workspace, 'source.png'), source);
    await writeNew(resolve(workspace, 'request.json'), JSON.stringify({ probe_id: id, model: config.model, endpoint: request.preview.endpoint, fields: request.preview.fields, instruction, operation_id: operationId, source_sha256: sha(source), state: 'submitting', request_reserved: true, training_eligible: false }, null, 2) + '\n');
    stage = 'submit';
    const response = await transport.post(request.url, { body, contentType: encoded.headers.get('content-type'), apiKey });
    responseMeta = { http_status: Number.isInteger(response.status) ? response.status : null, ...(Buffer.isBuffer(response.bytes) ? { response_bytes: response.bytes.length, response_sha256: sha(response.bytes) } : {}) };
    if (response.status !== 200) { const delay = retryAfterMs(response.headers?.['retry-after']); if (delay !== null) control.cooldown({ retryAfterMs: delay }); result = classifyProbeFailure(response); }
    else {
      stage = 'parse';
      if (!/^application\/json(?:;|$)/i.test(response.headers?.['content-type'] ?? '') || !Buffer.isBuffer(response.bytes) || response.bytes.length > 15 * 1024 * 1024) throw new Error('INVALID_RESPONSE');
      let payload; try { payload = JSON.parse(response.bytes.toString('utf8')); } catch { throw new Error('INVALID_JSON_RESPONSE'); }
      const parsed = parseImageResponse(payload);
      ledger.saveRecovery(id, { baseUrl: config.baseUrl, model: config.model, instruction, operation_id: operationId, source_sha256: sha(source), response: { data: [parsed.kind === 'base64' ? { b64_json: parsed.bytes.toString('base64') } : { url: parsed.url }], usage: parsed.usage } });
      stage = 'download';
      recoveryOwner = ledger.acquireRecovery(id); recoveryTimer = setInterval(() => { try { ledger.heartbeatRecovery(id, recoveryOwner); } catch {} }, 10000);
      const output = parsed.kind === 'base64' ? parsed.bytes : await transport.download(parsed.url);
      stage = 'store'; const metadata = await publishProbeOutput({ workspace, id, output, assertLease: () => ledger.assertRecovery(id, recoveryOwner) }); ledger.recordOutput(id, recoveryOwner, metadata);
      result = { ok: true, state: 'stored', code: null, output_sha256: metadata.sha256, output_bytes: metadata.bytes, usage: parsed.usage };
    }
  } catch (error) {
    if (!id) {
      if (['REQUEST_CAP_REACHED', 'PROBE_CONFIG_CHANGED', 'QUOTA_EXTENSION_INVALID', 'QUOTA_EXTENSION_CONFLICT'].includes(error.message)) Object.assign(error, { request_sent: false, acceptance: 'not_accepted' });
      throw error;
    }
    const safeCauses = new Set(['HTTP_TIMEOUT', 'HTTP_REQUEST_FAILED', 'HTTP_RESPONSE_FAILED', 'DNS_TIMEOUT', 'DNS_LOOKUP_FAILED', 'UNSAFE_ADDRESS', 'URL_NOT_ALLOWED', 'RESPONSE_TOO_LARGE', 'SUBMIT_REDIRECT_BLOCKED', 'INVALID_RESPONSE', 'INVALID_JSON_RESPONSE', 'INVALID_IMAGE_RESPONSE', 'INVALID_BASE64', 'INVALID_USAGE', 'INVALID_IMAGE_URL', 'UNSAFE_IMAGE_URL']);
    const notSent = stage === 'submit' && error.request_sent === false && error.acceptance === 'not_accepted';
    result = { ok: false, state: stage === 'prepare' || notSent ? 'not_sent' : ['download', 'store'].includes(stage) ? 'download_failed' : 'unknown', code: notSent ? 'SUBMIT_NOT_SENT' : stage === 'prepare' ? 'LOCAL_PREPARATION_FAILED' : ['download', 'store'].includes(stage) ? 'RESULT_STORAGE_FAILED' : 'SUBMIT_OUTCOME_UNKNOWN', ...(notSent ? { request_sent: false } : {}), diagnosis: safeCauses.has(error.message) ? error.message : 'NEEDS_PROVIDER_EVIDENCE', failure_phase: stage, ...responseMeta };
  } finally {
    try {
      if (id && result) {
        result = { ...result, probe_id: id, workspace, mode: 'production_probe', model: config.model, instruction, operation_id: operationId, ...(quotaApproval ? { quota_extension_id: quotaApproval.id } : {}), elapsed_ms: Date.now() - started, source_sha256: sha(source), request_reserved: true, api_call_permitted: stage !== 'prepare', training_eligible: false };
        if (recoveryOwner) ledger.assertRecovery(id, recoveryOwner);
        await writeNew(resolve(workspace, 'result.json'), JSON.stringify(result, null, 2) + '\n'); ledger.finish(id, result);
      }
    } finally { clearInterval(recoveryTimer); if (recoveryOwner) ledger.releaseRecovery(id, recoveryOwner); ledger.close(); }
  }
  return result;
}
