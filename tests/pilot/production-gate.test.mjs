import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { evaluateProductionGate, publicProviderConfig } from '../../lib/pilot/providers/production-gate.mjs';

const approved = () => ({ approved: true, baseUrl: 'https://images.example/v1', allowedHosts: ['images.example'], model: 'gpt-image-2.5-sunburst', maxRequests: 3, budgetMode: 'request_count' });
const key = { IMAGE_API_KEY: 'fixture-credential-value' };

test('legacy offline switch stays false and is independent from the pilot provider approval', async () => {
  const limits = JSON.parse(await readFile('config/offline-limits.json', 'utf8'));
  assert.equal(limits.real_api_enabled, false);
  const config = JSON.parse(await readFile('config/pilot-provider.json', 'utf8'));
  assert.equal(config.model, 'gpt-image-2.5-sunburst');
  assert.deepEqual(config.allowedHosts, ['api.example.com']);
  assert.equal(config.maxRequests, 10); assert.equal(config.budgetMode, 'request_count');
  assert.equal(config.retention_verified, false);
});

test('gate reports the first missing decision without ever echoing the credential', () => {
  const cases = [
    [{ env: key, config: { ...approved(), approved: false } }, 'REAL_API_DISABLED'],
    [{ env: key, config: { ...approved(), allowedHosts: ['other.example'] } }, 'ALLOWED_HOSTS_REQUIRED'],
    [{ env: key, config: { ...approved(), model: 'unconfirmed-model' } }, 'MODEL_NOT_CONFIRMED'],
    [{ env: key, config: { ...approved(), maxRequests: 11 } }, 'REQUEST_CAP_REQUIRED'],
    [{ env: key, config: { ...approved(), budgetMode: 'money' } }, 'REQUEST_CAP_REQUIRED'],
    [{ env: key, config: { ...approved(), priceMicros: 0 } }, 'PRICE_NOT_CONFIRMED'],
    [{ env: {}, config: approved() }, 'API_KEY_REQUIRED'],
    [{ env: { IMAGE_API_KEY: 'short' }, config: approved() }, 'API_KEY_REQUIRED'],
  ];
  for (const [input, code] of cases) { const result = evaluateProductionGate(input); assert.equal(result.code, code); assert.equal(JSON.stringify(result).includes('fixture-credential-value'), false); }
});

test('only a fully approved request-count round passes and the public summary hides the key', () => {
  assert.deepEqual(evaluateProductionGate({ config: approved(), env: key }), { ok: true, code: null, detail: null });
  const summary = publicProviderConfig(approved());
  assert.equal(summary.api_key_present, true); assert.equal(summary.api_key_exposed, false);
  assert.equal(JSON.stringify(summary).includes('fixture-credential-value'), false);
});

test('real probe refuses to run without explicit confirmation or without a terminal key', async () => {
  const script = resolve('scripts/pilot-real-check.mjs');
  const before = await readdir(resolve('runtime-data'), { withFileTypes: true }).then((rows) => rows.filter((row) => row.name === 'pilot-real').length).catch(() => 0);
  const noConfirm = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 30000, env: { ...process.env, IMAGE_API_KEY: 'fixture-credential-value' } });
  assert.equal(noConfirm.status, 2); assert.equal(JSON.parse(noConfirm.stderr).error, 'CONFIRMATION_REQUIRED');
  const noKey = spawnSync(process.execPath, [script, '--confirm-real-call'], { encoding: 'utf8', timeout: 30000, env: { ...process.env, IMAGE_API_KEY: '' } });
  assert.equal(noKey.status, 2); assert.equal(JSON.parse(noKey.stderr).error, 'API_KEY_REQUIRED');
  assert.equal(await readdir(resolve('runtime-data'), { withFileTypes: true }).then((rows) => rows.filter((row) => row.name === 'pilot-real').length).catch(() => 0), before);
});
