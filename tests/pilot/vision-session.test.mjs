import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
const module = await import('../../lib/pilot/vision/session.mjs').catch(() => ({}));

test('vision request cap is transactional and preserves unknown reservations across reopen', async () => {
  assert.equal(typeof module.VisionCallLedger, 'function'); const home = resolve('runtime-data/vision-session-tests', randomUUID()); await mkdir(home, { recursive: true }); const path = resolve(home, 'requests.sqlite');
  const policy = { baseUrl: 'https://images.example/v1', model: 'vision-model', maxRequests: 2 };
  const first = new module.VisionCallLedger(path); const second = new module.VisionCallLedger(path);
  try {
    const one = first.reserve(policy, 'plan'); second.reserve(policy, 'review');
    assert.throws(() => first.reserve(policy, 'plan'), /VISION_REQUEST_CAP/); first.finish(one, 'completed');
    assert.equal(second.stats().reserved, 2); assert.equal(second.stats().pending, 1);
    assert.throws(() => second.reserve({ ...policy, model: 'other' }, 'plan'), /VISION_POLICY_CHANGED/);
  } finally { first.close(); second.close(); }
  const reopened = new module.VisionCallLedger(path); try { assert.equal(reopened.stats().reserved, 2); } finally { reopened.close(); }
});

test('single-sample approval cannot be used for another source, rule version or review', () => {
  assert.equal(typeof module.assertVisionScope, 'function');
  const config = { singleSample: { operation: 'plan', datasetId: 'dataset-one', sourceId: 'source-one', sourceSha256: 'a'.repeat(64), rulesVersion: 'data-one-draft-1' } };
  const input = { config, operation: 'plan', datasetId: 'dataset-one', source: { id: 'source-one', sha256: 'a'.repeat(64) }, rulesVersion: 'data-one-draft-1' };
  assert.equal(module.assertVisionScope(input), true);
  assert.throws(() => module.assertVisionScope({ ...input, operation: 'review' }), /VISION_SCOPE_CONFLICT/);
  assert.throws(() => module.assertVisionScope({ ...input, datasetId: 'another' }), /VISION_SCOPE_CONFLICT/);
  assert.throws(() => module.assertVisionScope({ ...input, source: { ...input.source, id: 'another' } }), /VISION_SCOPE_CONFLICT/);
  assert.throws(() => module.assertVisionScope({ ...input, source: { ...input.source, sha256: 'b'.repeat(64) } }), /VISION_SCOPE_CONFLICT/);
  assert.throws(() => module.assertVisionScope({ ...input, rulesVersion: 'other' }), /VISION_SCOPE_CONFLICT/);
});

test('failed client call is counted once and raw errors never enter audit records', async () => {
  const home = resolve('runtime-data/vision-session-tests', randomUUID()); await mkdir(home, { recursive: true });
  const ledger = new module.VisionCallLedger(resolve(home, 'requests.sqlite')); const policy = { baseUrl: 'https://images.example/v1', model: 'vision-model', maxRequests: 2 };
  try {
    const client = module.limitVisionClient({ ledger, config: policy, kind: 'plan', client: { complete: async () => { throw new Error('secret-key-and-upstream-body'); } } });
    await assert.rejects(client.complete({ messages: [] }), /VISION_CALL_UNKNOWN/); assert.equal(ledger.stats().unknown, 1); assert.equal(JSON.stringify(ledger.rows()).includes('secret-key'), false);
  } finally { ledger.close(); }
});

test('single-call guard requires specific model, image upload and approved rules before reading material', () => {
  assert.equal(typeof module.assertSingleVisionCall, 'function');
  const config = { approved: true, baseUrl: 'https://images.example/v1', allowedHosts: ['images.example'], model: 'vision-model', maxRequests: 2, source_upload_authorized: true };
  const rules = { approved: true, common: {}, categories: [] }; const env = { VISION_API_KEY: 'fixture-vision-key' };
  assert.throws(() => module.assertSingleVisionCall({ config, rules, env, confirm: false }), /VISION_CONFIRMATION_REQUIRED/);
  assert.throws(() => module.assertSingleVisionCall({ config, rules: { ...rules, approved: false }, env, confirm: true }), /RULES_NOT_APPROVED/);
  assert.throws(() => module.assertSingleVisionCall({ config: { ...config, source_upload_authorized: false }, rules, env, confirm: true }), /VISION_UPLOAD_NOT_AUTHORIZED/);
  assert.equal(module.assertSingleVisionCall({ config, rules, env, confirm: true }), true);
});
