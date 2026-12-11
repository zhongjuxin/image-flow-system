import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { ProbeLedger, runRealProbe } from '../../lib/pilot/real-probe.mjs';
import { runP4Sample } from '../../lib/pilot/vision/sample.mjs';
import { makePng } from '../../scripts/build-fixtures.mjs';
const hash = (v) => createHash('sha256').update(v).digest('hex');
const config = { approved: true, baseUrl: 'https://images.example/v1', allowedHosts: ['images.example'], model: 'image-fixture', maxRequests: 10, budgetMode: 'request_count', source_upload_authorized: true };
async function home() { const p = resolve('runtime-data/p4-quota-tests', randomUUID()); await mkdir(p, { recursive: true }); return p; }
const grant = { approved: true, id: 'p4-deformation-extension-one', previousLimit: 10, additionalRequests: 1, operationIds: ['deformation-quota-recovery2'], evidenceRef: 'user-approved-paid-P4-tests' };

test('quota extension is append audited, operation scoped and cannot reset history or permit other requests', async () => {
  const directory = await home(); const ledger = new ProbeLedger(directory);
  try {
    for (let i = 0; i < 10; i++) ledger.reserve(config, `old-${i}`);
    assert.equal(typeof ledger.quotaExtensions, 'function', 'Missing quota extension audit');
    assert.throws(() => ledger.reserve(config, 'unrelated', grant), /REQUEST_CAP_REACHED|QUOTA_EXTENSION_INVALID/);
    const id = ledger.reserve(config, grant.operationIds[0], grant); assert.equal(ledger.count(), 11);
    assert.equal(ledger.quotaExtensions().length, 1); assert.equal(ledger.quotaExtensions()[0].additional_requests, 1);
    assert.throws(() => ledger.reserve(config, grant.operationIds[0], grant), /PROBE_OPERATION_EXISTS/);
    assert.throws(() => ledger.reserve(config, 'another', { ...grant, operationIds: ['another'] }), /QUOTA_EXTENSION_CONFLICT/);
    assert.throws(() => ledger.reserve(config, 'another', grant), /REQUEST_CAP_REACHED|QUOTA_EXTENSION_INVALID/);
    assert.equal(ledger.rows().filter((row) => row.id !== id).length, 10);
  } finally { ledger.close(); }
  const second = new ProbeLedger(directory); try { assert.equal(second.count(), 11); assert.equal(second.quotaExtensions().length, 1); } finally { second.close(); }
});

test('quota rejection is proven not sent and sample is blocked rather than unknown', async () => {
  const probeHome = await home(); const ledger = new ProbeLedger(probeHome); for (let i = 0; i < 10; i++) ledger.reserve(config, `old-${i}`); ledger.close();
  const image = makePng(); let posts = 0; let reviews = 0;
  await assert.rejects(runRealProbe({ home: probeHome, config, apiKey: 'fixture-key', source: image, operationId: 'blocked-one', transport: { post: async () => { posts++; } } }), (error) => error.message === 'REQUEST_CAP_REACHED' && error.request_sent === false && error.acceptance === 'not_accepted');
  const sampleHome = await home();
  const scope = { approved: true, id: 'blocked-sample', sourceSha256: hash(image), instruction: '局部形变', generationModel: 'image-fixture', reviewModel: 'vision-fixture', maxGenerationRequests: 1, maxReviewRequests: 1 };
  const result = await runP4Sample({ home: sampleHome, scope, sourceBytes: image, generate: () => runRealProbe({ home: probeHome, config, apiKey: 'fixture-key', source: image, operationId: scope.id, transport: { post: async () => { posts++; } } }), review: async () => { reviews++; } });
  assert.equal(result.state, 'generation_blocked'); assert.equal(result.code, 'REQUEST_CAP_REACHED'); assert.equal(result.generation_requests, 0); assert.equal(posts, 0); assert.equal(reviews, 0);
});

test('extended real probe makes exactly one post, records grant, and replay cannot resubmit', async () => {
  const directory = await home(); const ledger = new ProbeLedger(directory); for (let i = 0; i < 10; i++) ledger.reserve(config, `old-${i}`); ledger.close(); let posts = 0;
  const args = { home: directory, config, apiKey: 'fixture-key', source: makePng(), operationId: grant.operationIds[0], quotaApproval: grant, transport: { post: async () => { posts++; return { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ data: [{ b64_json: makePng(1).toString('base64') }] })) }; } } };
  const result = await runRealProbe(args); assert.equal(result.ok, true); assert.equal(result.quota_extension_id, grant.id);
  await assert.rejects(runRealProbe(args), /PROBE_OPERATION_EXISTS/); assert.equal(posts, 1);
});
