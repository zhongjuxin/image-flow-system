import test from 'node:test';
import assert from 'node:assert/strict';
const api = await import('../../lib/pilot/model-preflight.mjs').catch(() => ({}));

test('model visibility checks exact model without leaking model lists or credentials', async () => {
  assert.equal(typeof api.checkModelVisibility, 'function'); let calls = 0;
  const config = { baseUrl: 'https://api.example.com/v1', model: 'gpt-image-2.5-sunburst' };
  for (const visible of [true, false]) {
    const result = await api.checkModelVisibility({ config, apiKey: 'fixture-key', transport: { getJson: async (url) => { calls++; assert.equal(url, 'https://api.example.com/v1/models'); return { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ data: [{ id: visible ? config.model : 'private-other-model' }] })) }; } } });
    assert.equal(result.visible, visible); assert.equal(result.generation_requests, 0); assert.equal(JSON.stringify(result).includes('fixture-key'), false); assert.equal(JSON.stringify(result).includes('private-other-model'), false);
  }
  assert.equal(calls, 2);
});

test('unsupported model listing is inconclusive rather than proof of unusable model', async () => {
  assert.equal(typeof api.checkModelVisibility, 'function');
  for (const status of [404, 401, 403, 405]) {
    const result = await api.checkModelVisibility({ config: { baseUrl: 'https://api.example.com/v1', model: 'gpt-image-2.5-sunburst' }, apiKey: 'fixture-key', transport: { getJson: async () => ({ status, bytes: Buffer.from('secret server details') }) } });
    assert.equal(result.visible, null); assert.equal(result.code, 'MODEL_LIST_UNSUPPORTED'); assert.equal(result.http_status, status); assert.equal(JSON.stringify(result).includes('secret'), false);
  }
});

test('a rejected listing never implies the generation key is invalid or that billing occurred', async () => {
  const result = await api.checkModelVisibility({ config: { baseUrl: 'https://api.example.com/v1', model: 'gpt-image-2.5-sunburst' }, apiKey: 'fixture-key', transport: { getJson: async () => ({ status: 401, bytes: Buffer.from('{}') }) } });
  assert.equal(result.generation_requests, 0); assert.equal(result.verdict, 'INCONCLUSIVE'); assert.equal(result.diagnosis, 'LIST_ENDPOINT_NOT_AUTHORIZED');
});
