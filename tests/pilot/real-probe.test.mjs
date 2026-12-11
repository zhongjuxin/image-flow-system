import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { makePng } from '../../scripts/build-fixtures.mjs';
const probe = await import('../../lib/pilot/real-probe.mjs').catch(() => ({}));
const config = { approved: true, baseUrl: 'https://images.example/v1', allowedHosts: ['images.example'], model: 'gpt-image-2.5-sunburst', maxRequests: 10, budgetMode: 'request_count', source_upload_authorized: true };
async function home() { const path = resolve('runtime-data/probe-tests', randomUUID()); await mkdir(path, { recursive: true }); return path; }

test('probe reserves before transport, persists timeout risk and imports the old 503 against the total cap', async () => {
  assert.equal(typeof probe.runRealProbe, 'function', 'Missing durable real probe');
  const directory = await home(); const legacy = resolve(directory, 'probe-old'); await mkdir(legacy); await writeFile(resolve(legacy, 'result.json'), JSON.stringify({ code: 'SUBMIT_HTTP_503' }));
  let calls = 0;
  const result = await probe.runRealProbe({ home: directory, config, apiKey: 'fixture-credential', source: makePng(), transport: { post: async () => {
    calls++; const ledger = new probe.ProbeLedger(directory); try { assert.equal(ledger.count(), 2); assert.equal(ledger.rows().filter((r) => r.state === 'submitting').length, 1); } finally { ledger.close(); }
    throw new Error('HTTP_TIMEOUT fixture-credential');
  } } });
  assert.equal(calls, 1); assert.equal(result.state, 'unknown'); assert.equal(result.code, 'SUBMIT_OUTCOME_UNKNOWN'); assert.equal(JSON.stringify(result).includes('fixture-credential'), false);
  const ledger = new probe.ProbeLedger(directory); try { assert.equal(ledger.count(), 2); assert.equal(ledger.rows().filter((r) => r.state === 'unknown').length, 2); } finally { ledger.close(); }
});

test('transactional cap covers concurrent connections, different configurations and process-interrupted reservations', async () => {
  assert.equal(typeof probe.ProbeLedger, 'function'); const directory = await home(); const a = new probe.ProbeLedger(directory); const b = new probe.ProbeLedger(directory);
  try {
    for (let i = 0; i < 10; i++) (i % 2 ? a : b).reserve(config);
    assert.throws(() => a.reserve(config), /REQUEST_CAP_REACHED/); assert.equal(b.count(), 10);
    assert.throws(() => b.reserve({ ...config, maxRequests: 1 }), /PROBE_CONFIG_CHANGED/);
  } finally { a.close(); b.close(); }
  const reopened = new probe.ProbeLedger(directory); try { assert.equal(reopened.count(), 10); assert.throws(() => reopened.reserve(config), /REQUEST_CAP_REACHED/); } finally { reopened.close(); }
});

test('503 diagnosis exposes only a fixed category, never upstream messages, keys or URLs', () => {
  assert.equal(typeof probe.classifyProbeFailure, 'function');
  const cases = [
    ['当前分组下模型 gpt-image-2.5-sunburst 无可用渠道 https://private.example sk-secret', 'NO_AVAILABLE_CHANNEL'],
    ['no available channel for model', 'NO_AVAILABLE_CHANNEL'],
    ['upstream service unavailable', 'UPSTREAM_UNAVAILABLE'],
    ['invalid parameter quality', 'REQUEST_PARAMETER_REJECTED'],
    ['invalid api key sk-secret', 'AUTHENTICATION_REJECTED'],
    ['internal diagnostic with credential sk-secret', 'UNCLASSIFIED_UPSTREAM_ERROR'],
  ];
  for (const [message, category] of cases) { const result = probe.classifyProbeFailure({ status: 503, bytes: Buffer.from(JSON.stringify({ error: { message } })) }); assert.equal(result.diagnosis, category); assert.equal(result.state, 'unknown'); assert.equal(JSON.stringify(result).includes('sk-secret'), false); assert.equal(JSON.stringify(result).includes('private.example'), false); }
});

test('strict PNG success is stored; ambiguous output is not success and must not cause a new submit', async () => {
  assert.equal(typeof probe.runRealProbe, 'function'); let calls = 0;
  for (const valid of [true, false]) {
    const directory = await home(); const result = await probe.runRealProbe({ home: directory, config, apiKey: 'fixture-credential', source: makePng(), transport: { post: async () => { calls++; return { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ data: valid ? [{ b64_json: makePng().toString('base64') }] : [{ b64_json: 'invalid' }] })) }; } } });
    assert.equal(result.ok, valid); assert.equal(result.state, valid ? 'stored' : 'unknown');
    if (valid) assert.deepEqual(await readFile(resolve(result.workspace, 'output.png')), makePng());
  }
  assert.equal(calls, 2);
});

test('a failed download stays accepted and never claims the request was not sent', async () => {
  const directory = await home(); const result = await probe.runRealProbe({ home: directory, config, apiKey: 'fixture-credential', source: makePng(), transport: { post: async () => ({ status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ data: [{ url: 'https://images.example/output' }] })) }), download: async () => { throw new Error('DNS_LOOKUP_FAILED'); } } });
  assert.equal(result.state, 'download_failed'); assert.equal(result.api_call_permitted, true); assert.equal(result.request_reserved, true); assert.equal(result.ok, false);
});

test('submit transport and response parsing failures retain only safe phase diagnostics', async () => {
  const cases = [
    { response: null, error: new Error('HTTP_TIMEOUT'), diagnosis: 'HTTP_TIMEOUT', phase: 'submit', status: null },
    { response: { status: 200, headers: { 'content-type': 'text/html' }, bytes: Buffer.from('private details') }, diagnosis: 'INVALID_RESPONSE', phase: 'parse', status: 200 },
    { response: { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from('{invalid secret-key') }, diagnosis: 'INVALID_JSON_RESPONSE', phase: 'parse', status: 200 },
    { response: { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ data: [{ b64_json: 'invalid' }] })) }, diagnosis: 'INVALID_BASE64', phase: 'parse', status: 200 },
    { response: null, error: new Error('secret-key https://private.example'), diagnosis: 'NEEDS_PROVIDER_EVIDENCE', phase: 'submit', status: null },
  ];
  for (const item of cases) {
    const directory = await home(); let calls = 0;
    const result = await probe.runRealProbe({ home: directory, config, apiKey: 'fixture-credential', source: makePng(), transport: { post: async () => { calls++; if (item.error) throw item.error; return item.response; } } });
    assert.equal(result.state, 'unknown'); assert.equal(result.diagnosis, item.diagnosis); assert.equal(result.failure_phase, item.phase); assert.equal(result.http_status, item.status); assert.equal(calls, 1);
    assert.equal(JSON.stringify(result).includes('secret-key'), false); assert.equal(JSON.stringify(result).includes('private.example'), false);
    if (item.response) { assert.equal(result.response_bytes, item.response.bytes.length); assert.match(result.response_sha256, /^[a-f0-9]{64}$/); }
  }
});

test('explicit transport proof of no send is not unknown and never rolls back cumulative quota', async () => {
  const directory = await home();
  const result = await probe.runRealProbe({ home: directory, config, apiKey: 'fixture-key', source: makePng(), transport: { post: async () => { throw Object.assign(new Error('DNS_LOOKUP_FAILED'), { acceptance: 'not_accepted', request_sent: false }); } } });
  assert.equal(result.state, 'not_sent'); assert.equal(result.code, 'SUBMIT_NOT_SENT'); assert.equal(result.request_sent, false); assert.equal(result.request_reserved, true);
  const ledger = new probe.ProbeLedger(directory); try { assert.equal(ledger.count(), 1); assert.equal(ledger.rows()[0].state, 'not_sent'); } finally { ledger.close(); }
});

test('source path checks reject prefix siblings and unsupported CLI flags before reading a credential', async () => {
  assert.equal(typeof probe.readProbeSource, 'function');
  await assert.rejects(probe.readProbeSource('examples/images-other/secret.png'), /SOURCE_PATH_NOT_ALLOWED/);
  assert.equal(typeof probe.parseProbeArgs, 'function'); assert.throws(() => probe.parseProbeArgs(['--confirm-real-call', '--bogus']), /INVALID_ARGUMENT/);
  assert.throws(() => probe.parseProbeArgs(['--config']), /INVALID_ARGUMENT/);
});
