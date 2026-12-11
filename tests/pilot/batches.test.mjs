import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { PilotService } from '../../lib/pilot/service.mjs';
import { makePng } from '../../scripts/build-fixtures.mjs';
import { createPilotServer } from '../../lib/pilot/server.mjs';
const batches = await import('../../lib/pilot/batches.mjs').catch(() => ({}));
async function fixture() {
  const home = resolve('runtime-data/batch-tests', randomUUID()); await mkdir(home, { recursive: true });
  const manifest = { schema_version: '1.0', id: `batch-${randomUUID()}`, phase: 'probe', collection: 'unassigned', generation: { approved: true, baseUrl: 'https://images.example/v1', allowedHosts: ['images.example'], model: 'image-fixture', maxRequests: 10, budgetMode: 'request_count', source_upload_authorized: true }, policy: { version: 'fixture-v1', categories: ['漏油'], visionModel: 'vision-fixture', maxGenerationRequests: 1, maxPlanRequests: 2, maxReviewRequests: 1, batch_permitted: false, training_eligible: false, auto_approve_permitted: false }, entries: [{ source: { id: 'source-fixture', category: '漏油', sha256: 'a'.repeat(64), source_group_id: 'family-fixture' }, planRunId: `plan-${randomUUID()}`, rule: { id: 'oil-leak', version: 'one', approved: true, required_preserves: ['camera_view'] }, variants: [{ index: 0, runId: `gen-${randomUUID()}`, operationId: `op-${randomUUID()}` }] }], grants: [], limits: { generation: 1, plan: 2, review: 1, vision: 3 }, training_eligible: false, auto_approve_permitted: false };
  return { home, manifest };
}
test('batch freezes manifest and requires bound upload approval before queueing any step', async () => {
  assert.equal(typeof batches.BatchLedger, 'function'); const f = await fixture(); const ledger = new batches.BatchLedger(f.home);
  try {
    const status = ledger.register(f.manifest); assert.equal(status.completedSteps, 0);
    assert.throws(() => ledger.next({ fingerprint: status.fingerprint, expectedStep: 0 }), /APPROVAL_REQUIRED/);
    assert.throws(() => ledger.approve({ fingerprint: 'f'.repeat(64), actor: 'owner', reason: 'fixture', confirmUpload: true, operationId: 'one' }), /FINGERPRINT_CONFLICT/);
    ledger.approve({ fingerprint: status.fingerprint, actor: 'owner', reason: 'fixture', confirmUpload: true, operationId: 'one' });
    const step = ledger.next({ fingerprint: status.fingerprint, expectedStep: 0 }); assert.equal(step.current.state, 'queued');
    assert.equal(ledger.next({ fingerprint: status.fingerprint, expectedStep: 0 }).current.stepId, step.current.stepId);
    assert.throws(() => ledger.next({ fingerprint: status.fingerprint, expectedStep: 1 }), /STEP_CONFLICT/);
  } finally { ledger.close(); }
});
test('worker claim is fenced, completed polls do not progress, pause blocks queueing and stale steps reconcile', async () => {
  assert.equal(typeof batches.BatchLedger, 'function'); const f = await fixture(); let ledger = new batches.BatchLedger(f.home);
  const other = new batches.BatchLedger(f.home);
  try {
    const status = ledger.register(f.manifest); const fp = status.fingerprint;
    ledger.approve({ fingerprint: fp, actor: 'owner', reason: 'fixture', confirmUpload: true, operationId: 'one' }); ledger.next({ fingerprint: fp, expectedStep: 0 });
    const lease = ledger.claim({ now: 1000 }); assert.ok(lease); assert.equal(other.claim({ now: 1001 }), null);
    const nextLease = other.claim({ now: 62000 }); assert.ok(nextLease); assert.equal(nextLease.recovering, true);
    assert.throws(() => ledger.finish(lease, { state: 'completed' }, { now: 62001 }), /BATCH_LEASE_LOST/);
    other.finish(nextLease, { state: 'completed' }, { now: 62001 });
    assert.equal(ledger.status().completedSteps, 1); assert.equal(ledger.next({ fingerprint: fp, expectedStep: 0 }).completedSteps, 1);
    ledger.control('pause', fp); assert.throws(() => ledger.next({ fingerprint: fp, expectedStep: 1 }), /BATCH_PAUSED/);
    ledger.control('resume', fp); assert.equal(ledger.next({ fingerprint: fp, expectedStep: 1 }).current.stage, 'select');
  } finally { ledger.close(); other.close(); }
});
test('manifest rejects oversize grants, duplicate operation identities and calibration split conflicts', async () => {
  assert.equal(typeof batches.validateBatchManifest, 'function'); const f = await fixture();
  const grant = { approved: true, id: 'grant', previousLimit: 10, additionalRequests: 11, operationIds: [], evidenceRef: 'fixture' };
  assert.throws(() => batches.validateBatchManifest({ ...f.manifest, grants: [grant] }), /GRANT/);
  const entry = f.manifest.entries[0]; assert.throws(() => batches.validateBatchManifest({ ...f.manifest, entries: [entry, entry] }), /DUPLICATE|COUNT|LIMIT/);
  assert.throws(() => batches.validateBatchManifest({ ...f.manifest, phase: 'P7', chunkIndex: 2, predecessorId: null }), /P7|COUNT/);
});

test('P6 manifest requires four distinct-plan variants per original and three separately capped stage budgets', () => {
  assert.equal(typeof batches.validateBatchManifest, 'function');
  const categories = ['漏油', '裂纹']; const entries = []; const operations = [];
  for (let index = 0; index < 2; index++) {
    const suffix = String(index).padStart(4, '0'); const variants = [];
    for (let variant = 0; variant < 4; variant++) { const operationId = `p6-op-${suffix}-${variant}`; operations.push(operationId); variants.push({ index: variant, runId: `p6-gen-${suffix}-${variant}`, operationId, quotaGrantId: 'grant-0' }); }
    entries.push({ source: { id: `source-${suffix}`, category: categories[index], sha256: createHash('sha256').update(suffix).digest('hex'), source_group_id: `family-${suffix}`, path: resolve('runtime-data/batch-inputs', `${suffix}.png`) }, planRunId: `p6-plan-${suffix}`, rule: { id: 'oil-leak', version: 'one', approved: true, required_preserves: ['camera_view'] }, variants });
  }
  const grants = [{ approved: true, id: 'grant-0', previousLimit: 10, additionalRequests: 8, operationIds: operations, evidenceRef: 'fixture' }];
  const budgets = { plan: { base: 2, headroom: 1, cap: 3 }, generation: { base: 8, headroom: 1, cap: 9 }, review: { base: 8, headroom: 1, cap: 9 } };
  const base = { schema_version: '1.0', id: 'p6-fixture', phase: 'P6', collection: 'unassigned', generation: { approved: true, baseUrl: 'https://images.example/v1', allowedHosts: ['images.example'], model: 'image-fixture', maxRequests: 10, budgetMode: 'request_count', source_upload_authorized: true }, policy: { version: 'fixture-v1', categories, visionModel: 'vision-fixture', maxGenerationRequests: 1, maxPlanRequests: 2, maxReviewRequests: 1, batch_permitted: false, training_eligible: false, auto_approve_permitted: false }, entries, grants, budgets, limits: { generation: 9, plan: 3, review: 9, vision: 12 }, training_eligible: false, auto_approve_permitted: false };
  const acceptance = { confirmed: true, budgetsConfirmed: true, archiveLocationId: 'fixture' };
  assert.throws(() => batches.validateBatchManifest({ ...base, acceptance: { ...acceptance, confirmed: false } }), /P6_BUSINESS_CONFIRMATION_REQUIRED/);
  assert.throws(() => batches.validateBatchManifest({ ...base, budgets: { ...budgets, plan: { base: 2, headroom: 0, cap: 2 } }, acceptance }), /P6_BUDGET_INVALID/);
  const three = structuredClone(entries); three[0].variants.pop();
  assert.throws(() => batches.validateBatchManifest({ ...base, entries: three, acceptance }), /BATCH_PHASE_COUNT_INVALID|BATCH_LIMIT_CONFLICT/);
  const noPath = structuredClone(entries); delete noPath[0].source.path;
  assert.throws(() => batches.validateBatchManifest({ ...base, entries: noPath, acceptance }), /P6_SOURCE_PATH_REQUIRED/);
  const crossCategory = structuredClone(entries); crossCategory[1].source = { ...crossCategory[0].source, category: categories[1] };
  assert.equal(batches.validateBatchManifest({ ...base, entries: crossCategory, acceptance }).candidates, 8);
  assert.equal(batches.validateBatchManifest({ ...base, acceptance }).candidates, 8);
});
test('P6 stage budgets are enforced separately and cannot borrow from each other', async () => {
  const home = resolve('runtime-data/batch-tests', randomUUID()); await mkdir(home, { recursive: true });
  const operations = Array.from({ length: 4 }, (_, index) => `p6-budget-op-${index}`);
  const manifest = { schema_version: '1.0', id: 'p6-budget', phase: 'P6', collection: 'unassigned', generation: { approved: true, baseUrl: 'https://images.example/v1', allowedHosts: ['images.example'], model: 'image-fixture', maxRequests: 10, budgetMode: 'request_count', source_upload_authorized: true }, policy: { version: 'fixture-v1', categories: ['漏油'], visionModel: 'vision-fixture', maxGenerationRequests: 1, maxPlanRequests: 2, maxReviewRequests: 1, batch_permitted: false, training_eligible: false, auto_approve_permitted: false }, entries: [{ source: { id: 'source-budget', category: '漏油', sha256: 'a'.repeat(64), source_group_id: 'family-budget', path: resolve('runtime-data/batch-inputs', 'budget.png') }, planRunId: 'p6-budget-plan', rule: { id: 'oil-leak', version: 'one', approved: true, required_preserves: ['camera_view'] }, variants: operations.map((operationId, index) => ({ index, runId: `p6-budget-gen-${index}`, operationId, quotaGrantId: 'grant-budget' })) }], grants: [{ approved: true, id: 'grant-budget', previousLimit: 10, additionalRequests: 4, operationIds: operations, evidenceRef: 'fixture' }], budgets: { plan: { base: 1, headroom: 1, cap: 2 }, generation: { base: 4, headroom: 1, cap: 5 }, review: { base: 4, headroom: 1, cap: 5 } }, limits: { generation: 5, plan: 2, review: 5, vision: 7 }, acceptance: { confirmed: true, budgetsConfirmed: true, archiveLocationId: 'fixture' }, training_eligible: false, auto_approve_permitted: false };
  const ledger = new batches.BatchLedger(home);
  try {
    const status = ledger.register(manifest); assert.equal(status.budgets.plan.cap, 2); assert.equal(status.budgets.generation.cap, 5);
    ledger.reserveBudget('plan'); ledger.reserveBudget('plan'); assert.throws(() => ledger.reserveBudget('plan'), /BATCH_STAGE_CAP_REACHED/);
    for (let index = 0; index < 5; index++) ledger.reserveBudget('generation');
    assert.throws(() => ledger.reserveBudget('generation'), /BATCH_STAGE_CAP_REACHED/);
    assert.equal(ledger.status().budgets.generation.reserved, 5); assert.equal(ledger.status().budgets.review.reserved, 0);
    ledger.approve({ fingerprint: status.fingerprint, actor: 'fixture', reason: 'fixture', confirmUpload: true, operationId: 'approve-budget' });
    ledger.next({ fingerprint: status.fingerprint, expectedStep: 0 }); const token = ledger.claim(); assert.ok(token);
    ledger.failEntry(0, 'PLAN_VARIANT_COUNT'); ledger.finish(token, { state: 'failed_candidate', code: 'PLAN_VARIANT_COUNT' });
    const failed = ledger.status(); assert.equal(failed.failedSteps, 13); assert.equal(failed.completedSteps, 0); assert.equal(failed.current, null); assert.equal(failed.state, 'awaiting_human_review');
  } finally { ledger.close(); }
});
test('HTTP 202 queues exactly one approved step; independent host worker completes protocol fixture through human export', async (t) => {
  const f = await fixture(); const manifestDir = resolve(f.home, 'manifests'); await mkdir(manifestDir);
  const input = makePng(); const digest = createHash('sha256').update(input).digest('hex');
  f.manifest.entries[0].source.sha256 = digest;
  const inputHome = resolve('runtime-data/batch-inputs'); await mkdir(inputHome, { recursive: true }); await writeFile(resolve(inputHome, digest + '.png'), input, { flag: 'w' });
  await writeFile(resolve(manifestDir, f.manifest.id + '.json'), JSON.stringify(f.manifest));
  let imagePosts = 0; let visionPosts = 0;
  const plan = { subject: { kind: 'device', attributes: [] }, preserves: ['camera_view'], variants: [{ instruction: '仅添加目标油迹，其余保留。', changes: ['目标油迹'], preserves: ['camera_view'] }] };
  const transport = { post: async (url) => {
    if (url.endsWith('/images/edits')) { imagePosts++; return { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ data: [{ b64_json: makePng(1).toString('base64') }] })) }; }
    visionPosts++; return { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(visionPosts === 1 ? plan : { verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION' }) } }] })) };
  } };
  const options = { batchHome: resolve(f.home, 'batches'), manifestHome: manifestDir, probeHome: resolve(f.home, 'probes'), groupHome: resolve(f.home, 'groups'), env: { IMAGE_API_KEY: 'fixture-key', VISION_API_KEY: 'fixture-key' }, transport };
  const deliveryRoot = resolve(f.home, 'deliveries'); await mkdir(deliveryRoot);
  f.manifest.acceptance = { confirmed: true, budgetsConfirmed: true, archiveLocationId: 'fixture' };
  await writeFile(resolve(manifestDir, f.manifest.id + '.json'), JSON.stringify(f.manifest));
  const control = new PilotService({ ...options, env: {}, deliveryHome: resolve(f.home, 'delivery-registry'), deliveryLocation: async () => ({ id: 'fixture', path: deliveryRoot }) }); const worker = new PilotService(options);
  const server = createPilotServer({ service: control }); await new Promise((done) => server.listen(0, '127.0.0.1', done)); t.after(async () => { await worker.stop(); await new Promise((done) => server.close(done)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, data, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Image-Workflow': 'local-v1', ...headers }, body: JSON.stringify(data) });
  const created = await post('/api/pilot/batches', { batchId: f.manifest.id }); assert.equal(created.status, 201); const start = await created.json(); const path = `/api/pilot/batches/${f.manifest.id}`;
  assert.equal((await post(path + '/next', { fingerprint: start.fingerprint, expectedStep: 0 })).status, 400); assert.equal(imagePosts, 0);
  assert.equal((await post(path + '/approve', { fingerprint: start.fingerprint, actor: 'fixture-owner', reason: 'fixture-only, no real service', confirmUpload: true, operationId: 'one' }, { Origin: 'https://outside.example' })).status, 403);
  assert.equal((await post(path + '/approve', { fingerprint: start.fingerprint, actor: 'fixture-owner', reason: 'fixture-only, no real service', confirmUpload: true, operationId: 'one' })).status, 200);
  for (let index = 0; index < 4; index++) {
    const accepted = await post(path + '/next', { fingerprint: start.fingerprint, expectedStep: index }); assert.equal(accepted.status, 202);
    await post(path + '/next', { fingerprint: start.fingerprint, expectedStep: index });
    const status = await worker.batches.processOne(f.manifest.id); assert.equal(status.completedSteps, index + 1);
    await post(path + '/next', { fingerprint: start.fingerprint, expectedStep: index }); assert.equal(control.batches.status(f.manifest.id).completedSteps, index + 1);
  }
  assert.equal(imagePosts, 1); assert.equal(visionPosts, 2);
  const page = await (await fetch(base + path + '/artifacts?limit=1')).json(); assert.equal(page.items.length, 1); assert.equal(page.items[0].status, 'review_pending');
  assert.equal((await control.exportBatch(f.manifest.id)).count, 0);
  const row = page.items[0]; await control.review(row.run_id, { artifactId: row.artifact_id, revision: row.revision, decision: 'approve', actor: 'fixture-owner', reason: 'protocol fixture only, not a real human quality verdict', operationId: randomUUID() });
  const exported = await control.exportBatch(f.manifest.id); const replay = await control.exportBatch(f.manifest.id); assert.equal(exported.count, 1); assert.equal(replay.rows[0].reused, true); assert.equal(imagePosts, 1);
  const report = await (await fetch(base + path + '/report')).json();
  assert.equal(report.total, 1); assert.equal(report.generated, 1); assert.equal(report.failed, 0); assert.equal(report.human.approved, 1); assert.equal(report.ai.pass, 1); assert.equal(report.money.verified, false);
  assert.equal((await post(path + '/archive', { locationId: 'fixture', confirmDestination: false })).status, 400);
  const archived = await (await post(path + '/archive', { locationId: 'fixture', confirmDestination: true })).json();
  assert.equal(archived.count, 1, JSON.stringify(archived)); assert.equal(archived.generated, 1); assert.equal(archived.directory, resolve(deliveryRoot, 'P6', f.manifest.id));
  assert.equal((await (await fetch(base + path + '/verify-archive')).json()).verified, true);
  const archivedRows = (await readFile(resolve(archived.directory, 'manifest.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(archivedRows.length, 1); assert.equal(archivedRows[0].variant_id, row.run_id); assert.equal(archivedRows[0].human_decision, 'approve');
  await readFile(resolve(archived.directory, '候选清单.csv')); await readFile(resolve(archived.directory, '批次配置.json')); await readFile(resolve(archived.directory, '批次报告.json')); await readFile(resolve(archived.directory, 'COMPLETE.json'));
  await readFile(resolve(archived.directory, '全部候选', '漏油', 'family-fixture', '原图.png')); await readFile(resolve(archived.directory, '全部候选', '漏油', 'family-fixture', '变体01.png'));
  assert.equal((await (await post(path + '/archive', { locationId: 'fixture', confirmDestination: true })).json()).reused, true);
  assert.equal((await post(path + '/deliver', { locationId: 'fixture', confirmDestination: false })).status, 400);
  const delivered = await (await post(path + '/deliver', { locationId: 'fixture', confirmDestination: true })).json();
  assert.equal(delivered.count, 1, JSON.stringify(delivered)); assert.equal(delivered.verified, true); assert.match(delivered.versionId, /^v-[a-f0-9]{16}$/); assert.equal(delivered.directory, resolve(archived.directory, '通过项交付', delivered.versionId));
  assert.equal((await (await post(path + '/verify-delivery', { versionId: delivered.versionId })).json()).verified, true);
  await readFile(resolve(delivered.directory, '通过照片', `${row.run_id}.png`)); await readFile(resolve(delivered.directory, '对应原图', `${row.run_id}.png`)); await readFile(resolve(delivered.directory, '交付清单.csv')); await readFile(resolve(delivered.directory, 'COMPLETE.json'));
  assert.equal((await (await post(path + '/deliver', { locationId: 'fixture', confirmDestination: true })).json()).reused, true);
  const current = (await (await fetch(base + path + '/artifacts?limit=1')).json()).items[0];
  await control.review(current.run_id, { artifactId: current.artifact_id, revision: current.revision, decision: 'defer', actor: 'fixture-owner', reason: 'fixture defer blocks delivery', operationId: randomUUID() });
  const afterDefer = await (await fetch(base + path + '/report')).json(); assert.equal(afterDefer.human.deferred, 1); assert.equal(afterDefer.human.approved, 0);
  assert.equal((await post(path + '/deliver', { locationId: 'fixture', confirmDestination: true })).status, 400);
  assert.equal((await post(path + '/verify-delivery', { versionId: delivered.versionId })).status, 400);
});
