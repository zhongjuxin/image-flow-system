import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { makePng } from '../../scripts/build-fixtures.mjs';
import * as probes from '../../lib/pilot/real-probe.mjs';
import { ProviderControl } from '../../lib/pilot/provider-control.mjs';
import { writeImmutableFile } from '../../lib/pilot/immutable-file.mjs';
import { createHash } from 'node:crypto';
const config = { approved: true, baseUrl: 'https://images.example/v1', allowedHosts: ['images.example'], model: 'fixture-image', maxRequests: 10, budgetMode: 'request_count', source_upload_authorized: true };
async function home() { const path = resolve('runtime-data/probe-recovery-tests', randomUUID()); await mkdir(path, { recursive: true }); return path; }
test('immutable snapshot quarantines partial staging files and never overwrites published bytes', async () => {
  const directory = await home(); const path = resolve(directory, 'snapshot.json'); const bytes = Buffer.from('{"ok":true}'); const digest = createHash('sha256').update(bytes).digest('hex');
  await writeFile(`${path}.${digest}.part`, 'partial'); await writeImmutableFile(path, bytes); assert.deepEqual(await readFile(path), bytes);
  await assert.rejects(writeImmutableFile(path, 'different'), /IMMUTABLE_FILE_CONFLICT/);
});

test('real probe response persists shared Retry-After cooldown across controllers', async () => {
  const directory = await home(); await probes.runRealProbe({ home: directory, config, apiKey: 'fixture-credential', source: makePng(), transport: { post: async () => ({ status: 429, headers: { 'retry-after': '2' }, bytes: Buffer.from('{}') }) } });
  const accountId = `account-${createHash('sha256').update(new URL(config.baseUrl).origin).digest('hex').slice(0, 24)}`;
  const control = new ProviderControl(resolve(directory, 'provider-control.sqlite'), { accountId, capacity: 2, refillPerMs: 1 / 1000 });
  try { const gate = control.takeSubmission(); assert.equal(gate.ok, false); assert.equal(gate.reason, 'PROVIDER_COOLDOWN'); assert.ok(gate.waitMs > 0); } finally { control.close(); }
});

test('accepted URL download resumes without another POST and preserves original failure snapshot', async () => {
  const directory = await home(); let posts = 0;
  const failed = await probes.runRealProbe({ home: directory, config, apiKey: 'fixture-credential', source: makePng(), operationId: 'one', transport: { post: async () => { posts++; return { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ data: [{ url: 'https://images.example/output?signed=private' }] })) }; }, download: async () => { throw Error('DNS_LOOKUP_FAILED'); } } });
  const before = await readFile(resolve(failed.workspace, 'result.json'));
  assert.equal(typeof probes.resumeRealProbe, 'function');
  const result = await probes.resumeRealProbe({ home: directory, config, probeId: failed.probe_id, transport: { download: async () => makePng(1), post: () => { throw Error('MUST_NOT_POST'); } } });
  assert.equal(result.state, 'stored'); assert.equal(posts, 1); assert.equal(JSON.stringify(result).includes('signed=private'), false);
  assert.deepEqual(await readFile(resolve(failed.workspace, 'result.json')), before);
  const replay = await probes.resumeRealProbe({ home: directory, config, probeId: failed.probe_id, transport: { download: () => { throw Error('MUST_NOT_DOWNLOAD'); } } }); assert.deepEqual(replay, result);
  const ledger = new probes.ProbeLedger(directory); try { assert.equal(ledger.count(), 1); assert.equal(ledger.operation('one').state, 'stored'); } finally { ledger.close(); }
});
test('concurrent recovery is fenced and interrupted publication resumes without a second POST', async () => {
  const directory = await home(); const failed = await probes.runRealProbe({ home: directory, config, apiKey: 'fixture-credential', source: makePng(), transport: { post: async () => ({ status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ data: [{ url: 'https://images.example/output' }] })) }), download: async () => { throw Error('HTTP_TIMEOUT'); } } });
  let started; let release; const ready = new Promise((done) => { started = done; }); const wait = new Promise((done) => { release = done; });
  const active = probes.resumeRealProbe({ home: directory, config, probeId: failed.probe_id, transport: { download: async () => { started(); await wait; return makePng(1); } }, checkpoint: () => { throw Error('INTERRUPTED'); } }); await ready;
  await assert.rejects(probes.resumeRealProbe({ home: directory, config, probeId: failed.probe_id, transport: {} }), /PROBE_RECOVERY_BUSY/); release(); await assert.rejects(active, /INTERRUPTED/);
  const result = await probes.resumeRealProbe({ home: directory, config, probeId: failed.probe_id, transport: { download: async () => { throw Error('URL_EXPIRED_MUST_REUSE_RECEIPT'); } } }); assert.equal(result.state, 'stored');
});

test('accepted provider evidence attaches a bound result with idempotent replay after recovery', async () => {
  const directory = await home(); const failed = await probes.runRealProbe({ home: directory, config, apiKey: 'fixture-credential', source: makePng(), operationId: 'evidence-generation', transport: { post: async () => { throw Error('HTTP_TIMEOUT'); } } });
  const ledger = new probes.ProbeLedger(directory); const result = { baseUrl: config.baseUrl, model: config.model, instruction: failed.instruction, source_sha256: failed.source_sha256, operation_id: 'evidence-generation', response: { data: [{ b64_json: makePng(1).toString('base64') }] } };
  const proof = { actor: 'fixture', reason: 'provider supplied result', evidenceRef: 'receipt-bound-to-request', operationId: 'attach-one' };
  try { ledger.attachRecovery(failed.probe_id, result, proof); ledger.attachRecovery(failed.probe_id, result, proof); ledger.reconcile({ ...proof, operationId: 'accepted-one', probeId: failed.probe_id, expectedState: 'unknown', conclusion: 'accepted' }); } finally { ledger.close(); }
  const restored = await probes.resumeRealProbe({ home: directory, config, probeId: failed.probe_id, transport: {} }); assert.equal(restored.state, 'stored');
  const reopened = new probes.ProbeLedger(directory); try { reopened.attachRecovery(failed.probe_id, result, proof); assert.equal(reopened.count(), 1); } finally { reopened.close(); }
});

test('unknown reconciliation is evidence-bound, append-only, idempotent and never resets quota', async () => {
  const directory = await home(); const failed = await probes.runRealProbe({ home: directory, config, apiKey: 'fixture-credential', source: makePng(), transport: { post: async () => { throw Error('HTTP_TIMEOUT'); } } });
  const ledger = new probes.ProbeLedger(directory);
  try {
    assert.equal(typeof ledger.reconcile, 'function');
    const input = { probeId: failed.probe_id, operationId: 'evidence-one', actor: 'fixture', reason: 'provider evidence', evidenceRef: 'local-receipt-001', conclusion: 'not_accepted', expectedState: 'unknown' };
    assert.throws(() => ledger.reconcile({ ...input, evidenceRef: '' }), /EVIDENCE_REQUIRED/);
    const result = ledger.reconcile(input); assert.equal(result.state, 'not_sent'); assert.deepEqual(ledger.reconcile(input), result);
    assert.throws(() => ledger.reconcile({ ...input, conclusion: 'accepted' }), /OPERATION_CONFLICT/); assert.equal(ledger.count(), 1);
  } finally { ledger.close(); }
});
