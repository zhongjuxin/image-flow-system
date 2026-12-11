import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { makePng } from '../../scripts/build-fixtures.mjs';
import { runRealProbe, ProbeLedger } from '../../lib/pilot/real-probe.mjs';
const sample = await import('../../lib/pilot/vision/sample.mjs').catch(() => ({}));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function fixture() {
  const home = resolve('runtime-data/p4-sample-tests', randomUUID()); await mkdir(home, { recursive: true });
  const source = makePng(); const instruction = '在目标接缝添加短油痕，保留其它结构。';
  const scope = { approved: true, id: 'oil-leak-sample-01', sourceSha256: hash(source), instruction, generationModel: 'image-fixture', reviewModel: 'vision-fixture', rule: { id: 'oil-leak', version: 'v1', approved: true }, maxGenerationRequests: 1, maxReviewRequests: 1 };
  return { home, source, scope };
}

test('real probe uses a frozen instruction and persists operation identity instead of hardcoded background editing', async () => {
  const { home, source } = await fixture(); const instruction = '在接缝添加油迹。'; let multipart;
  const result = await runRealProbe({ home, source, instruction, operationId: 'sample-generation-one', config: { approved: true, baseUrl: 'https://images.example/v1', allowedHosts: ['images.example'], model: 'image-fixture', maxRequests: 10, budgetMode: 'request_count', source_upload_authorized: true }, apiKey: 'fixture-key', transport: { post: async (_url, args) => { multipart = args.body.toString(); return { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ data: [{ b64_json: makePng(1).toString('base64') }] })) }; } } });
  assert.match(multipart, new RegExp(instruction)); assert.equal(result.instruction, instruction); assert.equal(result.operation_id, 'sample-generation-one');
  const ledger = new ProbeLedger(home); try { assert.equal(ledger.operation('sample-generation-one').state, 'stored'); assert.throws(() => ledger.reserve({ baseUrl: 'https://images.example/v1', model: 'image-fixture', maxRequests: 10, budgetMode: 'request_count', allowedHosts: ['images.example'] }, 'sample-generation-one'), /PROBE_OPERATION_EXISTS/); } finally { ledger.close(); }
});

test('one generation and one review receive actual instruction and two images; replay makes no paid calls', async () => {
  assert.equal(typeof sample.runP4Sample, 'function', 'Missing bounded P4 sample pipeline'); const { home, source, scope } = await fixture(); let generations = 0; let reviews = 0;
  const args = { home, sourceBytes: source, scope, generate: async ({ instruction, operationId }) => { generations++; assert.equal(instruction, scope.instruction); assert.ok(operationId); return { ok: true, state: 'stored', outputBytes: makePng(1), output_sha256: hash(makePng(1)), model: scope.generationModel }; }, review: async ({ sourceBytes, resultBytes, instruction }) => { reviews++; assert.deepEqual(sourceBytes, source); assert.deepEqual(resultBytes, makePng(1)); assert.equal(instruction, scope.instruction); return { verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION', approved: false, auto_approve_permitted: false }; } };
  const first = await sample.runP4Sample(args); assert.equal(first.state, 'reviewed'); assert.equal(first.approved, false); assert.equal(first.training_eligible, false); assert.equal(first.review.verdict, 'pass');
  const next = await sample.runP4Sample(args); assert.deepEqual(next, first); assert.equal(generations, 1); assert.equal(reviews, 1);
  assert.deepEqual(await readFile(resolve(home, 'output.png')), makePng(1));
});

test('503 or timeout remains unknown and replay never resubmits', async () => {
  const { home, source, scope } = await fixture(); let calls = 0;
  const args = { home, sourceBytes: source, scope, generate: async () => { calls++; throw new Error('HTTP_TIMEOUT credential-must-not-leak'); }, review: async () => { throw new Error('must not review'); } };
  const result = await sample.runP4Sample(args); assert.equal(result.state, 'generation_unknown'); assert.equal(JSON.stringify(result).includes('credential-must-not-leak'), false);
  assert.equal((await sample.runP4Sample(args)).state, 'generation_unknown'); assert.equal(calls, 1);
});

test('proven connection-before-send failure is generation_not_sent rather than ambiguous unknown', async () => {
  const { home, source, scope } = await fixture(); let calls = 0;
  const args = { home, sourceBytes: source, scope, generate: async () => { calls++; return { ok: false, state: 'not_sent', request_sent: false, diagnosis: 'DNS_LOOKUP_FAILED', failure_phase: 'submit' }; }, review: async () => { throw new Error('must not review'); } };
  assert.equal((await sample.runP4Sample(args)).state, 'generation_not_sent');
  assert.equal((await sample.runP4Sample(args)).state, 'generation_not_sent'); assert.equal(calls, 1);
});

test('crash after saving output resumes only review without another generation', async () => {
  const { home, source, scope } = await fixture(); let generations = 0; let reviews = 0;
  const args = { home, sourceBytes: source, scope, generate: async () => { generations++; return { ok: true, state: 'stored', outputBytes: makePng(1), output_sha256: hash(makePng(1)), model: scope.generationModel }; }, review: async () => { reviews++; return { verdict: 'uncertain', reason_code: 'NOT_VISIBLE', approved: false, auto_approve_permitted: false }; } };
  await assert.rejects(sample.runP4Sample({ ...args, checkpoint: ({ phase }) => { if (phase === 'output_stored') throw new Error('SIMULATED_CRASH'); } }), /SIMULATED_CRASH/);
  const result = await sample.runP4Sample(args); assert.equal(result.state, 'reviewed'); assert.equal(result.review.verdict, 'uncertain'); assert.equal(generations, 1); assert.equal(reviews, 1);
});

test('review committed before result publication replays the snapshot without paid calls', async () => {
  const { home, source, scope } = await fixture(); let generations = 0; let reviews = 0;
  const args = { home, sourceBytes: source, scope, generate: async () => { generations++; return { ok: true, state: 'stored', outputBytes: makePng(1), output_sha256: hash(makePng(1)), model: scope.generationModel }; }, review: async () => { reviews++; return { verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION' }; } };
  await assert.rejects(sample.runP4Sample({ ...args, checkpoint: ({ phase }) => { if (phase === 'review_committed') throw Error('CRASH'); } }), /CRASH/);
  const result = await sample.runP4Sample(args); assert.equal(result.state, 'reviewed'); assert.equal(generations, 1); assert.equal(reviews, 1);
  assert.deepEqual(JSON.parse(await readFile(resolve(home, 'result.json'), 'utf8')), result);
});

test('bound stored probe recovers an interrupted sample without generating twice', async () => {
  const { home, source, scope } = await fixture(); let calls = 0;
  const generated = { ok: true, state: 'stored', outputBytes: makePng(1), output_sha256: hash(makePng(1)), model: scope.generationModel };
  const args = { home, sourceBytes: source, scope, generate: async () => { calls++; throw Error('INTERRUPTION_AFTER_PROBE'); }, review: async () => ({ verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION' }) };
  await sample.runP4Sample(args);
  const result = await sample.runP4Sample({ ...args, recoverGeneration: async ({ operationId }) => { assert.equal(operationId, scope.id); return generated; } });
  assert.equal(result.state, 'reviewed'); assert.equal(calls, 1);
});

test('review failure never generates again and does not automatically retry vision', async () => {
  const { home, source, scope } = await fixture(); let generations = 0; let reviews = 0;
  const args = { home, sourceBytes: source, scope, generate: async () => { generations++; return { ok: true, state: 'stored', outputBytes: makePng(1), output_sha256: hash(makePng(1)), model: scope.generationModel }; }, review: async () => { reviews++; throw new Error('sensitive details'); } };
  assert.equal((await sample.runP4Sample(args)).state, 'review_unknown'); assert.equal((await sample.runP4Sample(args)).state, 'review_unknown'); assert.equal(generations, 1); assert.equal(reviews, 1);
});

test('concurrent invocations cannot create a second paid generation', async () => {
  const { home, source, scope } = await fixture(); let started; let finish; let generations = 0;
  const ready = new Promise((r) => { started = r; }); const waiting = new Promise((r) => { finish = r; });
  const args = { home, sourceBytes: source, scope, generate: async () => { generations++; started(); await waiting; return { ok: true, state: 'stored', outputBytes: makePng(1), output_sha256: hash(makePng(1)), model: scope.generationModel }; }, review: async () => ({ verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION' }) };
  const active = sample.runP4Sample(args); await ready;
  try { await assert.rejects(sample.runP4Sample(args), /SAMPLE_BUSY/); } finally { finish(); }
  assert.equal((await active).state, 'reviewed'); assert.equal(generations, 1);
});

test('stored output tampering blocks replay before any review or generation', async () => {
  const { home, source, scope } = await fixture(); let calls = 0;
  const args = { home, sourceBytes: source, scope, generate: async () => { calls++; return { ok: true, state: 'stored', outputBytes: makePng(1), output_sha256: hash(makePng(1)), model: scope.generationModel }; }, review: async () => ({ verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION' }) };
  await sample.runP4Sample(args); await writeFile(resolve(home, 'output.png'), makePng(2));
  await assert.rejects(sample.runP4Sample(args), /SAMPLE_OUTPUT_CONFLICT/); assert.equal(calls, 1);
});

test('changed source, instruction, model or existing output blocks use without external calls', async () => {
  const { home, source, scope } = await fixture(); let calls = 0;
  const args = { home, sourceBytes: source, scope, generate: async () => { calls++; return { ok: false, state: 'unknown' }; }, review: async () => {} };
  await assert.rejects(sample.runP4Sample({ ...args, sourceBytes: makePng(2) }), /SAMPLE_SOURCE_CONFLICT/); assert.equal(calls, 0);
  await sample.runP4Sample(args);
  for (const change of [{ instruction: 'different' }, { reviewModel: 'another' }, { generationModel: 'another' }]) await assert.rejects(sample.runP4Sample({ ...args, scope: { ...scope, ...change } }), /SAMPLE_POLICY_CHANGED/);
  const other = await fixture(); await writeFile(resolve(other.home, 'output.png'), 'unknown file');
  await assert.rejects(sample.runP4Sample({ ...args, ...{ home: other.home, scope: other.scope } }), /SAMPLE_OUTPUT_CONFLICT/); assert.equal(calls, 1);
});
