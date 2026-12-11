import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { makePng } from '../../scripts/build-fixtures.mjs';
import { DatabaseSync } from 'node:sqlite';
const closeout = await import('../../lib/pilot/vision/closeout.mjs').catch(() => ({}));
const hash = (b) => createHash('sha256').update(b).digest('hex');
async function fixture() {
  const home = resolve('runtime-data/p4-closeout-tests', randomUUID()); await mkdir(home, { recursive: true });
  const result = { sample_id: 'oil-leak-one', state: 'reviewed', model: 'image-fixture', review_model: 'vision-fixture', source_sha256: hash(makePng()), output_sha256: hash(makePng(1)), instruction: '添加油迹', review: { verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION' }, approved: false, training_eligible: false };
  await writeFile(resolve(home, 'source.png'), makePng()); await writeFile(resolve(home, 'output.png'), makePng(1)); await writeFile(resolve(home, 'result.json'), JSON.stringify(result));
  return { home, result };
}

test('human approval is append-only and bound to actual source, instruction and output hashes', async () => {
  assert.equal(typeof closeout.recordHumanDecision, 'function'); const { home, result } = await fixture();
  const input = { sampleDirectory: home, decision: 'approve', actor: 'local-owner', reason: '用户明确表示本张生图满意', evidenceRef: 'user-confirmed-satisfaction', operationId: 'human-one', expectedOutputSha256: result.output_sha256 };
  const a = await closeout.recordHumanDecision(input); assert.deepEqual(await closeout.recordHumanDecision(input), a);
  assert.equal(a.instruction_sha256, hash(result.instruction)); assert.equal(a.training_use_authorized, false);
  assert.equal(JSON.parse(await readFile(resolve(home, 'result.json'), 'utf8')).approved, false);
  await assert.rejects(closeout.recordHumanDecision({ ...input, decision: 'reject' }), /HUMAN_OPERATION_CONFLICT/);
  await writeFile(resolve(home, 'output.png'), makePng(2)); await assert.rejects(closeout.recordHumanDecision({ ...input, operationId: 'human-two' }), /SAMPLE_EVIDENCE_CHANGED/);
});

test('incomplete AI review does not count as validated human pairing', async () => {
  const { home, result } = await fixture(); await writeFile(resolve(home, 'result.json'), JSON.stringify({ ...result, state: 'review_unknown' }));
  await assert.rejects(closeout.recordHumanDecision({ sampleDirectory: home, decision: 'approve', actor: 'owner', reason: 'ok', evidenceRef: 'user', operationId: 'op', expectedOutputSha256: result.output_sha256 }), /SAMPLE_NOT_REVIEWED/);
});

test('step journal runs paid stage once across replay, failure and policy changes', async () => {
  assert.equal(typeof closeout.onceCalibrationStep, 'function'); const { home } = await fixture(); let calls = 0;
  const input = { home, policy: { model: 'vision-fixture', source: 'one' }, step: 'plan-one', run: async () => { calls++; return { status: 'planned' }; } };
  const a = await closeout.onceCalibrationStep(input); assert.deepEqual(await closeout.onceCalibrationStep(input), a); assert.equal(calls, 1);
  await assert.rejects(closeout.onceCalibrationStep({ ...input, policy: { ...input.policy, model: 'changed' } }), /CALIBRATION_POLICY_CHANGED/);
  const failed = { ...input, step: 'plan-two', run: async () => { calls++; throw new Error('sensitive-upstream'); } };
  assert.equal((await closeout.onceCalibrationStep(failed)).state, 'unknown'); assert.equal((await closeout.onceCalibrationStep(failed)).state, 'unknown'); assert.equal(calls, 2);
});

test('pending sample is read from its database, never misreported as not_run because result.json is absent', async () => {
  assert.equal(typeof closeout.readPendingSample, 'function'); const { home } = await fixture();
  const db = new DatabaseSync(resolve(home, 'sample.sqlite')); db.exec('CREATE TABLE sample(id INTEGER PRIMARY KEY,state TEXT,data TEXT);');
  db.prepare('INSERT INTO sample VALUES(1,?,?)').run('generation_unknown', JSON.stringify({ generation_requests: 1, review_requests: 0, code: 'GENERATION_OUTCOME_UNKNOWN' })); db.close();
  const value = await closeout.readPendingSample(home); assert.equal(value.state, 'generation_unknown'); assert.equal(value.generation_requests, 1); assert.equal(value.needs_reconciliation, true);
  assert.equal((await closeout.readPendingSample(resolve(home, 'missing'))).state, 'not_run');
});

test('closeout report does not pass one positive sample or count synthetic labels as human decisions', () => {
  assert.equal(typeof closeout.evaluateP4Closeout, 'function');
  const record = { category: '漏油', state: 'reviewed', ai: 'pass', human: 'approve', provenance: 'human', instructionKnown: true };
  const report = closeout.evaluateP4Closeout({ records: [record], controls: [{ expected: 'fail', actual: 'fail', provenance: 'synthetic' }] });
  assert.equal(report.complete, false); assert.ok(report.blockers.includes('CROSS_CATEGORY_HUMAN_REVIEW_MISSING')); assert.equal(report.metrics.evaluable, 1); assert.equal(report.metrics.falseAcceptRate, null);
  assert.equal(report.controls.tested, 1); assert.equal(report.controls.passed, 1); assert.equal(report.batch_permitted, false);
  const synthetic = closeout.evaluateP4Closeout({ records: [{ ...record, provenance: 'synthetic' }] }); assert.equal(synthetic.metrics.evaluable, 0);
});
