import test from 'node:test';
import assert from 'node:assert/strict';
import { makePng } from '../../scripts/build-fixtures.mjs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
const module = await import('../../lib/pilot/providers/openai-images.mjs').catch(() => ({}));

test('Playground request builder matches source contract without making requests', async () => {
  assert.equal(typeof module.buildEditRequest, 'function', 'Missing offline Images API request builder');
  const result = module.buildEditRequest({ baseUrl: 'https://api.example.com/v1', model: 'gpt-image-sunburst', instruction: 'change background only', source: makePng(), size: '1024x1024', quality: 'medium', outputFormat: 'png' });
  assert.equal(result.url, 'https://api.example.com/v1/images/edits');
  assert.equal(result.body.get('model'), 'gpt-image-sunburst');
  assert.equal(result.body.get('image[]').type, 'image/png');
  assert.equal(result.body.get('image'), null);
  assert.equal(result.body.get('output_format'), 'png');
  assert.equal(result.body.get('n'), null);
  assert.equal(result.preview.mode, 'request_preview_only');
  assert.equal(result.preview.api_call_permitted, false);
  assert.equal(JSON.stringify(result.preview).includes('base64'), false);
});

test('default multipart matches Playground auto size and quality, with opt-in base64 response', () => {
  const args = { baseUrl: 'https://api.example.com/v1', model: 'gpt-image-2.5-sunburst', instruction: 'edit', source: makePng() };
  const request = module.buildEditRequest(args);
  assert.equal(request.body.get('size'), 'auto'); assert.equal(request.body.get('quality'), 'auto'); assert.equal(request.body.get('moderation'), 'auto');
  assert.equal(request.body.get('response_format'), null);
  const explicit = module.buildEditRequest({ ...args, responseFormatB64Json: true }); assert.equal(explicit.body.get('response_format'), 'b64_json');
  assert.equal(explicit.preview.parameters.size, 'auto'); assert.equal(explicit.preview.parameters.response_format, 'b64_json');
});

test('probe command stays offline and refuses the old paid-edit option', () => {
  const script = resolve('scripts/probe-provider.mjs');
  const preview = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(preview.status, 0, preview.stderr); assert.equal(JSON.parse(preview.stdout).api_call_permitted, false);
  const live = spawnSync(process.execPath, [script, '--edits'], { encoding: 'utf8' });
  assert.equal(live.status, 1); assert.equal(JSON.parse(live.stderr).error, 'REAL_PROBE_DISABLED_SETUP_ONLY');
});

test('live adapter remains unconditionally disabled even if supplied a key', async () => {
  assert.equal(typeof module.OpenAIImagesProvider, 'function', 'Missing disabled live adapter boundary');
  const provider = new module.OpenAIImagesProvider();
  await assert.rejects(provider.submit({ apiKey: 'example-not-a-real-key' }), /REAL_GENERATION_DISABLED/);
  assert.throws(() => module.buildEditRequest({ baseUrl: 'http://127.0.0.1', model: 'x', instruction: 'edit', source: makePng() }), /INVALID_API_BASE/);
});
