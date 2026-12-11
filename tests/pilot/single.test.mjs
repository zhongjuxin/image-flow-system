import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { makePng } from '../../scripts/build-fixtures.mjs';
import { ProbeLedger } from '../../lib/pilot/real-probe.mjs';
import { PilotLedger } from '../../lib/pilot/ledger.mjs';
import { createPilotServer } from '../../lib/pilot/server.mjs';
import { PilotService } from '../../lib/pilot/service.mjs';
import { exportPilot, verifyExportForUse } from '../../lib/pilot/export.mjs';
const single = await import('../../lib/pilot/single.mjs').catch(() => ({}));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function setup() {
  const home = resolve('runtime-data/single-tests', randomUUID()); await mkdir(home, { recursive: true });
  const source = makePng(); const policy = { version: 'fixture-v1', categories: ['漏油'], visionModel: 'vision-fixture', maxPlanRequests: 2, maxReviewRequests: 1, maxGenerationRequests: 1, batch_permitted: false, training_eligible: false, auto_approve_permitted: false };
  const generation = { approved: true, baseUrl: 'https://images.example/v1', allowedHosts: ['images.example'], model: 'image-fixture', maxRequests: 10, budgetMode: 'request_count', source_upload_authorized: true };
  const rule = { id: 'oil-leak', version: 'fixture-rule-v1', approved: true, required_preserves: ['camera_view'] };
  const row = { id: 'source-fixture', source_group_id: 'family-fixture', category: '漏油', sha256: sha(source) };
  let posts = 0; let vision = 0;
  const transport = { post: async (url) => {
    if (url.endsWith('/images/edits')) { posts++; return { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ data: [{ b64_json: makePng(1).toString('base64') }], usage: { total_tokens: 8 } })) }; }
    vision++; return { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION' }) } }], usage: { total_tokens: 12 } })) };
  } };
  return { home, probeHome: resolve(home, 'probes'), source, row, policy, generation, rule, transport, env: { IMAGE_API_KEY: 'fixture-key', VISION_API_KEY: 'fixture-key' }, counts: () => ({ posts, vision }) };
}
async function approve(f, stage) {
  const state = await single.singleStatus(f.home);
  return single.approveSingle({ home: f.home, stage, fingerprint: state.fingerprint, actor: 'fixture', reason: 'explicit fixture approval', operationId: `${stage}-approval`, confirmUpload: true });
}
test('real single task requires bound approval, preserves identity and waits for human before export', async () => {
  assert.equal(typeof single.createSingleTask, 'function'); const f = await setup();
  await single.createSingleTask({ ...f, directory: f.home, sourceBytes: f.source, source: f.row, instruction: '仅在目标接缝添加油迹，其余保持。', collection: 'unassigned', groupHome: resolve(f.home, 'groups') });
  await assert.rejects(single.executeSingle({ ...f, stage: 'generate' }), /APPROVAL_REQUIRED/); assert.equal(f.counts().posts, 0);
  await approve(f, 'generate'); const generated = await single.executeSingle({ ...f, stage: 'generate' }); assert.equal(generated.state, 'stored');
  await single.executeSingle({ ...f, stage: 'generate' }); assert.equal(f.counts().posts, 1);
  const ledger = new PilotLedger(resolve(f.home, 'ledger.sqlite'));
  try {
    assert.equal(ledger.stats().requestCount, 1); const artifact = ledger.pageArtifacts().items[0]; assert.equal(artifact.task_id, generated.task_id); assert.equal(ledger.task(artifact.task_id).split, 'unassigned');
    await assert.rejects(exportPilot({ directory: f.home, ledger }), /NO_APPROVED/);
  } finally { ledger.close(); }
  await approve(f, 'review'); await single.executeSingle({ ...f, stage: 'review' }); assert.equal(f.counts().vision, 1);
  const reopened = new PilotLedger(resolve(f.home, 'ledger.sqlite'));
  try {
    const artifact = reopened.pageArtifacts().items[0]; assert.equal(artifact.status, 'review_pending');
    reopened.review({ artifactId: artifact.artifact_id, revision: 1, decision: 'approve', actor: 'human-fixture', reason: 'fixture acceptance', operationId: randomUUID() });
    const pkg = await exportPilot({ directory: f.home, ledger: reopened }); assert.equal((await verifyExportForUse({ directory: f.home, ledger: reopened, exportId: pkg.export_id })).count, 1);
    const row = JSON.parse((await readFile(resolve(pkg.directory, 'shard-000001/manifest.jsonl'), 'utf8')).trim()); assert.equal(row.instruction, '仅在目标接缝添加油迹，其余保持。'); assert.equal(row.training_eligible, false); assert.match(row.contract_sha256, /^[a-f0-9]{64}$/); assert.equal(row.rule_version, f.rule.version);
  } finally { reopened.close(); }
});
test('planning freezes variants without generation and selecting a variant requires new approval', async () => {
  const f = await setup(); await single.createSingleTask({ ...f, sourceBytes: f.source, source: f.row, instruction: null, collection: 'calibration', groupHome: resolve(f.home, 'groups') });
  await approve(f, 'plan'); let calls = 0;
  const transport = { post: async () => { calls++; return { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ subject: { kind: '设备', attributes: [] }, preserves: ['camera_view'], variants: [{ instruction: '仅添加目标油迹，其余保持。', changes: ['目标油迹'], preserves: ['camera_view'] }] }) } }] })) }; } };
  const planned = await single.executeSingle({ ...f, transport, stage: 'plan' }); assert.equal(planned.status, 'planned');
  await single.executeSingle({ ...f, transport, stage: 'plan' }); assert.equal(calls, 1); assert.equal(f.counts().posts, 0);
  const second = resolve(f.home, 'same-source-plan'); await single.createSingleTask({ ...f, directory: second, sourceBytes: f.source, source: f.row, instruction: null, collection: 'calibration', groupHome: resolve(f.home, 'groups') });
  await approve({ ...f, home: second }, 'plan'); await single.executeSingle({ ...f, home: second, transport, stage: 'plan' }); assert.equal(calls, 1);
  const child = resolve(f.home, 'child'); const candidate = await single.selectSingleVariant({ home: f.home, directory: child, variantIndex: 0, groupHome: resolve(f.home, 'groups') });
  assert.equal(candidate.contract.instruction, '仅添加目标油迹，其余保持。'); assert.deepEqual(candidate.approvals, []);
  await assert.rejects(single.executeSingle({ ...f, home: child, stage: 'generate' }), /APPROVAL_REQUIRED/);
});

test('HTTP single task preview and approval use existing loopback guards without accepting keys', async (t) => {
  const f = await setup(); const runId = `single-http-${randomUUID()}`; const directory = resolve('runtime-data/pilot', runId);
  await single.createSingleTask({ ...f, directory, sourceBytes: f.source, source: f.row, instruction: '添加油迹', collection: 'unassigned', groupHome: resolve(f.home, 'groups') });
  const service = new PilotService({ env: f.env, transport: f.transport, probeHome: f.probeHome, groupHome: resolve(f.home, 'groups') }); const server = createPilotServer({ service }); await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(async () => { await service.stop(); await new Promise((done) => server.close(done)); });
  const base = `http://127.0.0.1:${server.address().port}`; const path = `/api/pilot/runs/${runId}`;
  const post = (action, data, headers = {}) => fetch(base + path + action, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Image-Workflow': 'local-v1', ...headers }, body: JSON.stringify(data) });
  const status = await (await fetch(base + path + '/single')).json(); assert.equal(status.contract.instruction, '添加油迹');
  assert.equal((await fetch(base + path + '/single/source')).status, 200);
  assert.equal((await post('/start', {})).status, 400); assert.equal(f.counts().posts, 0);
  assert.equal((await post('/single/execute', { stage: 'generate' })).status, 400);
  const approval = { stage: 'generate', fingerprint: status.fingerprint, actor: 'fixture', reason: 'fixture explicit upload', operationId: 'http-approval', confirmUpload: true };
  assert.equal((await post('/single/approve', { ...approval, apiKey: 'must-not-accept' })).status, 400);
  assert.equal((await post('/single/approve', approval, { Origin: 'https://outside.example' })).status, 403);
  assert.equal((await post('/single/approve', approval)).status, 200);
  assert.equal((await post('/single/execute', { stage: 'generate' })).status, 200); assert.equal(f.counts().posts, 1);
  assert.equal((await post('/single/execute', { stage: 'generate' })).status, 200); assert.equal(f.counts().posts, 1);
});

test('pause, missing credentials, group conflicts and request caps stop before a POST', async () => {
  const f = await setup(); await single.createSingleTask({ ...f, sourceBytes: f.source, source: f.row, instruction: '添加油迹', groupHome: resolve(f.home, 'groups') });
  await approve(f, 'generate');
  await assert.rejects(single.executeSingle({ ...f, stage: 'generate', env: {} }), /API_KEY_REQUIRED/); assert.equal(f.counts().posts, 0);
  await single.pauseSingle(f.home); await assert.rejects(single.executeSingle({ ...f, stage: 'generate' }), /RUN_PAUSED/); await single.pauseSingle(f.home, false);
  const probes = new ProbeLedger(f.probeHome); try { for (let i = 0; i < 10; i++) probes.reserve(f.generation); } finally { probes.close(); }
  await assert.rejects(single.executeSingle({ ...f, stage: 'generate' }), /REQUEST_CAP_REACHED/); assert.equal(f.counts().posts, 0);
  assert.equal((await single.singleStatus(f.home)).stages.generate.state, 'blocked'); assert.equal((await single.executeSingle({ ...f, stage: 'generate' })).state, 'blocked');
  await assert.rejects(single.createSingleTask({ ...f, directory: resolve(f.home, 'other'), sourceBytes: f.source, source: f.row, instruction: '添加油迹', collection: 'calibration', groupHome: resolve(f.home, 'groups') }), /SOURCE_GROUP_CONFLICT/);
});

test('concurrent execution is fenced and completed probe resumes after coordinator interruption', async () => {
  const f = await setup(); await single.createSingleTask({ ...f, sourceBytes: f.source, source: f.row, instruction: '添加油迹', groupHome: resolve(f.home, 'groups') }); await approve(f, 'generate');
  let started; let release; const ready = new Promise((done) => { started = done; }); const wait = new Promise((done) => { release = done; }); let posts = 0;
  const transport = { post: async (...args) => { posts++; started(); await wait; return f.transport.post(...args); } };
  const active = single.executeSingle({ ...f, transport, stage: 'generate', checkpoint: () => { throw Error('COORDINATOR_INTERRUPTED'); } }); await ready;
  try { await assert.rejects(single.executeSingle({ ...f, transport, stage: 'generate' }), /SINGLE_BUSY/); } finally { release(); }
  await assert.rejects(active, /COORDINATOR_INTERRUPTED/);
  const result = await single.executeSingle({ ...f, transport, stage: 'generate' }); assert.equal(result.state, 'stored'); assert.equal(posts, 1);
});

test('operation-scoped quota extension permits one new generation and rejects another operation', async () => {
  const f = await setup();
  const probes = new ProbeLedger(f.probeHome);
  try { for (let i = 0; i < 10; i++) probes.reserve(f.generation); } finally { probes.close(); }
  const quota = { approved: true, id: 'fixture-extension-one', previousLimit: 10, additionalRequests: 1, operationIds: ['quota-gen'], evidenceRef: 'fixture-evidence' };
  await single.createSingleTask({ ...f, sourceBytes: f.source, source: f.row, instruction: '添加油迹', groupHome: resolve(f.home, 'groups'), operationId: 'quota-gen', quotaApproval: quota });
  await approve(f, 'generate');
  const result = await single.executeSingle({ ...f, stage: 'generate' }); assert.equal(result.state, 'stored'); assert.equal(f.counts().posts, 1);
  const ledger = new ProbeLedger(f.probeHome); try { assert.equal(ledger.count(), 11); assert.equal(ledger.quotaExtensions().length, 1); } finally { ledger.close(); }
  const otherHome = resolve(f.home, 'other');
  await single.createSingleTask({ ...f, home: otherHome, directory: otherHome, sourceBytes: f.source, source: f.row, instruction: '添加油迹', groupHome: resolve(f.home, 'groups'), operationId: 'other-gen', quotaApproval: quota });
  await approve({ ...f, home: otherHome }, 'generate');
  await assert.rejects(single.executeSingle({ ...f, home: otherHome, stage: 'generate' }), /QUOTA_EXTENSION_INVALID|REQUEST_CAP_REACHED/); assert.equal(f.counts().posts, 1);
});

test('review retry is explicit, preserves the prior unknown and restores a reviewed state', async () => {
  const f = await setup();
  await single.createSingleTask({ ...f, sourceBytes: f.source, source: f.row, instruction: '添加油迹', groupHome: resolve(f.home, 'groups') });
  await approve(f, 'generate'); await single.executeSingle({ ...f, stage: 'generate' });
  await approve(f, 'review');
  const failed = await single.executeSingle({ ...f, env: f.env, transport: { post: async () => { throw Error('transient'); } }, stage: 'review' });
  assert.equal(failed.reason_code, 'REVIEW_CALL_FAILED'); assert.equal((await single.singleStatus(f.home)).stages.review.state, 'review_unknown');
  await assert.rejects(single.retrySingleReview({ home: f.home, review: async () => ({ verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION' }), operationId: 'retry-one', reason: 'fixture', confirm: false }), /REVIEW_RETRY_CONFIRMATION_REQUIRED/);
  const retried = await single.retrySingleReview({ home: f.home, review: async () => ({ verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION' }), operationId: 'retry-one', reason: 'fixture', confirm: true });
  assert.equal(retried.verdict, 'pass'); assert.equal(retried.prior_review.reason_code, 'REVIEW_CALL_FAILED');
  assert.equal((await single.singleStatus(f.home)).stages.review.state, 'reviewed');
});

test('unknown operation never falls back to a new submit and approval conflicts fail closed', async () => {
  assert.equal(typeof single.createSingleTask, 'function'); const f = await setup();
  await single.createSingleTask({ ...f, directory: f.home, sourceBytes: f.source, source: f.row, instruction: '添加油迹', collection: 'calibration', groupHome: resolve(f.home, 'groups') });
  await assert.rejects(single.approveSingle({ home: f.home, stage: 'generate', fingerprint: 'f'.repeat(64), actor: 'fixture', reason: 'fixture', operationId: 'wrong', confirmUpload: true }), /FINGERPRINT_CONFLICT/);
  await approve(f, 'generate'); let calls = 0; const transport = { post: async () => { calls++; throw Error('HTTP_TIMEOUT'); } };
  assert.equal((await single.executeSingle({ ...f, transport, stage: 'generate' })).state, 'unknown');
  await single.executeSingle({ ...f, transport, stage: 'generate' }); assert.equal(calls, 1);
});
