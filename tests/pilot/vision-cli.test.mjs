import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createVisionClient } from '../../lib/pilot/vision/client.mjs';
import { makePng } from '../../scripts/build-fixtures.mjs';

function cli(args) { return spawnSync(process.execPath, ['scripts/pilot-vision.mjs', ...args], { encoding: 'utf8', env: { ...process.env, VISION_API_KEY: '' } }); }

test('single-vision CLI requires confirmation and refuses batch flags or contradictory operations', () => {
  assert.equal(JSON.parse(cli(['--plan']).stderr).error, 'VISION_CONFIRMATION_REQUIRED');
  assert.equal(JSON.parse(cli(['--plan', '--confirm-vision-call']).stderr).error, 'API_KEY_REQUIRED');
  for (const args of [['--plan', '--review'], ['--batch'], ['--status', '--index'], ['--snapshot']]) assert.equal(JSON.parse(cli(args).stderr).error, 'INVALID_ARGUMENT');
});

test('vision client refuses placeholder pictures, too many images and truncated responses', async () => {
  let calls = 0; const transport = { post: async () => { calls++; return { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ choices: [{ message: { content: '{"verdict":"pass"}' }, finish_reason: 'length' }] })) }; } };
  const client = createVisionClient({ baseUrl: 'https://images.example/v1', model: 'vision-model', apiKey: 'fixture-vision-key', transport });
  await assert.rejects(client.complete({ messages: [{ role: 'user', content: [{ type: 'image', source: 'placeholder' }] }] }), /INVALID_VISION_MESSAGE/); assert.equal(calls, 0);
  const part = { type: 'image_url', image_url: { url: `data:image/png;base64,${makePng().toString('base64')}` } };
  await assert.rejects(client.complete({ messages: [{ role: 'user', content: [part, part, part] }] }), /TOO_MANY_VISION_IMAGES/); assert.equal(calls, 0);
  await assert.rejects(client.complete({ messages: [{ role: 'user', content: ['text'].map((text) => ({ type: 'text', text })) }] }), /TRUNCATED_VISION_RESPONSE/); assert.equal(calls, 1);
});
