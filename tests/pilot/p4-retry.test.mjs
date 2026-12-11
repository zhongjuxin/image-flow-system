import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { makePng } from '../../scripts/build-fixtures.mjs';
import { runCalibrationCase } from '../../lib/pilot/vision/calibration.mjs';
const hash = (value) => createHash('sha256').update(value).digest('hex');
const retryApi = await import('../../lib/pilot/vision/retry.mjs').catch(() => ({}));
async function fixture() {
  const home = resolve('runtime-data/p4-retry-tests', randomUUID()); await mkdir(home, { recursive: true });
  const sourceBytes = makePng();
  const policy = { id: 'p4-one', category: '螺栓松动', sourceSha256: hash(sourceBytes), generationModel: 'image-fixture', reviewModel: 'vision-fixture', providerId: 'fixture-site', rule: { approved: true, id: 'bolt-loose', version: 'v1', required_preserves: ['camera_view'] } };
  const approval = { approved: true, previousSampleId: policy.id, sourceSha256: policy.sourceSha256, retryId: 'p4-one-attempt2', attemptNo: 2, maxGenerationRequests: 1, duplicate_charge_risk_accepted: true, evidenceRef: 'explicit-user-test-approval' };
  return { home, sourceBytes, policy, approval };
}
const plan = { subject: { kind: '设备', attributes: ['紧固件'] }, preserves: ['camera_view'], variants: [{ instruction: '使目标螺栓轻微退出，其他部位保留。', changes: ['螺栓松动'], preserves: ['camera_view'] }] };

test('explicit retry retains original unknown and paid plan while creating a distinct stable operation', async () => {
  const f = await fixture(); let plans = 0; let generation = 0; let reviews = 0; const ids = [];
  const input = { ...f, client: { complete: async () => { plans++; return JSON.stringify(plan); } }, generate: async ({ operationId }) => { generation++; ids.push(operationId); return generation === 1 ? { ok: false, state: 'unknown' } : { ok: true, state: 'stored', model: 'image-fixture', outputBytes: makePng(1), output_sha256: hash(makePng(1)) }; }, review: async () => { reviews++; return { verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION' }; } };
  assert.equal((await runCalibrationCase(input)).state, 'generation_unknown');
  const original = new DatabaseSync(resolve(f.home, 'sample/sample.sqlite'), { readOnly: true }); const before = original.prepare('SELECT state,data,fingerprint FROM sample').get(); original.close();
  const next = await runCalibrationCase({ ...input, retryApproval: f.approval });
  assert.equal(next.state, 'reviewed'); assert.equal(next.sample_id, f.approval.retryId); assert.equal(next.output, resolve(f.home, 'sample-attempt-2'));
  assert.deepEqual(ids, ['p4-one', 'p4-one-attempt2']); assert.equal(plans, 1); assert.equal(reviews, 1);
  assert.deepEqual(await runCalibrationCase({ ...input, retryApproval: f.approval }), next); assert.equal(generation, 2);
  const prior = new DatabaseSync(resolve(f.home, 'sample/sample.sqlite'), { readOnly: true }); try { assert.deepEqual(prior.prepare('SELECT state,data,fingerprint FROM sample').get(), before); } finally { prior.close(); }
});

test('retry cannot be inferred from unknown, reuse old operation or override source and approval', async () => {
  assert.equal(typeof retryApi.selectCalibrationAttempt, 'function'); const f = await fixture();
  await assert.rejects(retryApi.selectCalibrationAttempt({ home: f.home, policy: f.policy, approval: f.approval }), /RETRY_PREDECESSOR_NOT_UNKNOWN/);
  await runCalibrationCase({ ...f, client: { complete: async () => JSON.stringify(plan) }, generate: async () => ({ ok: false, state: 'unknown' }), review: async () => {} });
  for (const change of [{ approved: false }, { retryId: f.policy.id }, { sourceSha256: 'a'.repeat(64) }, { maxGenerationRequests: 10 }, { duplicate_charge_risk_accepted: false }, { attemptNo: 3 }]) {
    await assert.rejects(retryApi.selectCalibrationAttempt({ home: f.home, policy: f.policy, approval: { ...f.approval, ...change } }), /RETRY_NOT_APPROVED/);
  }
  const normal = await retryApi.selectCalibrationAttempt({ home: f.home, policy: f.policy }); assert.equal(normal.id, f.policy.id); assert.equal(normal.directory, resolve(f.home, 'sample'));
});

test('third recovery requires frozen predecessor DNS proof and separate explicit approval', async () => {
  const f = await fixture();
  const input = { ...f, client: { complete: async () => JSON.stringify(plan) }, generate: async () => ({ ok: false, state: 'unknown', diagnosis: 'DNS_LOOKUP_FAILED', failure_phase: 'submit', http_status: null }), review: async () => {} };
  await runCalibrationCase(input); await runCalibrationCase({ ...input, retryApproval: f.approval });
  const { readFile } = await import('node:fs/promises');
  const prior = await readFile(resolve(f.home, 'sample-attempt-2/scope.json'));
  const recovery = { ...f.approval, retryId: 'p4-one-attempt3', attemptNo: 3, predecessorAttemptNo: 2, predecessorScopeSha256: hash(prior), cause: 'DNS_LOOKUP_FAILED' };
  const args = { home: f.home, policy: f.policy, approval: recovery };
  const selected = await retryApi.selectCalibrationAttempt(args); assert.equal(selected.attemptNo, 3); assert.equal(selected.directory, resolve(f.home, 'sample-attempt-3'));
  await assert.rejects(retryApi.selectCalibrationAttempt({ ...args, approval: { ...recovery, predecessorScopeSha256: '0'.repeat(64) } }), /RETRY_PREDECESSOR_EVIDENCE_CONFLICT/);
  await assert.rejects(retryApi.selectCalibrationAttempt({ ...args, approval: { ...recovery, cause: 'HTTP_TIMEOUT' } }), /RETRY_NOT_APPROVED/);
});

test('quota recovery requires original scope fingerprint and absence of an upstream operation', async () => {
  const f = await fixture(); const { ProbeLedger } = await import('../../lib/pilot/real-probe.mjs');
  const probeHome = resolve(f.home, 'probe-ledger'); await mkdir(probeHome);
  const limits = { baseUrl: 'https://images.example/v1', model: 'image-fixture', maxRequests: 10, budgetMode: 'request_count', allowedHosts: ['images.example'] };
  const ledger = new ProbeLedger(probeHome); for (let i = 0; i < 10; i++) ledger.reserve(limits, `old-${i}`); ledger.close();
  await runCalibrationCase({ ...f, client: { complete: async () => JSON.stringify(plan) }, generate: async () => ({ ok: false, state: 'unknown' }), review: async () => {} });
  const scope = await readFile(resolve(f.home, 'sample/scope.json'));
  const approval = { ...f.approval, cause: 'REQUEST_CAP_REACHED', predecessorAttemptNo: 1, predecessorScopeSha256: hash(scope) };
  const selected = await retryApi.selectCalibrationAttempt({ home: f.home, policy: f.policy, approval, probeHome }); assert.equal(selected.attemptNo, 2);
  const changed = new DatabaseSync(resolve(probeHome, 'requests.sqlite')); const id = changed.prepare('SELECT id FROM requests LIMIT 1').get().id; changed.prepare('UPDATE operations SET operation_id=? WHERE request_id=?').run(f.policy.id, id); changed.close();
  await assert.rejects(retryApi.selectCalibrationAttempt({ home: f.home, policy: f.policy, approval, probeHome }), /RETRY_PREDECESSOR_EVIDENCE_CONFLICT/);
});

test('a second unknown attempt cannot automatically create a third', async () => {
  const f = await fixture(); let requests = 0;
  const input = { ...f, client: { complete: async () => JSON.stringify(plan) }, generate: async () => { requests++; return { ok: false, state: 'unknown' }; }, review: async () => {} };
  await runCalibrationCase(input); const retry = { ...input, retryApproval: f.approval };
  assert.equal((await runCalibrationCase(retry)).state, 'generation_unknown'); assert.equal((await runCalibrationCase(retry)).state, 'generation_unknown'); assert.equal(requests, 2);
});
