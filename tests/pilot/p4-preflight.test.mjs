import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { makePng } from '../../scripts/build-fixtures.mjs';
const api = await import('../../lib/pilot/vision/preflight.mjs').catch(() => ({}));
async function fixture() {
  const home = resolve('runtime-data/p4-preflight-tests', randomUUID()); const root = resolve(home, 'sources'); await mkdir(root, { recursive: true });
  const path = resolve(root, 'one.png'); const bytes = makePng(); await writeFile(path, bytes);
  const source = { id: 'source-one', category: '漏油', path, root, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const item = { id: 'one', sourceId: source.id, category: source.category, sourceSha256: source.sha256 };
  return { home, root, path, bytes, config: { datasetId: 'snapshot-one', cases: [item], negativeControl: item }, index: { dataset_id: 'snapshot-one', source_root: root, sources: [source] }, rules: { source_root: root } };
}

test('missing external source root is diagnosed before any output or paid-stage creation', async () => {
  assert.equal(typeof api.prepareCalibrationMaterials, 'function'); const input = await fixture();
  const missing = resolve(input.home, 'disconnected-drive'); input.rules.source_root = missing; input.index.source_root = missing; input.index.sources[0].root = missing;
  await assert.rejects(api.prepareCalibrationMaterials(input), /MATERIAL_ROOT_UNAVAILABLE/);
  assert.deepEqual(await readdir(input.home), ['sources']);
});

test('available disk but missing file and changed bytes have different errors', async () => {
  const input = await fixture(); input.index.sources[0].path = resolve(input.root, 'absent.png');
  await assert.rejects(api.prepareCalibrationMaterials(input), /MATERIAL_FILE_MISSING/);
  input.index.sources[0].path = input.path; await writeFile(input.path, makePng(1));
  await assert.rejects(api.prepareCalibrationMaterials(input), /MATERIAL_CHANGED/);
});

test('read-only material preflight loads all bound sources without requests or writes', async () => {
  const input = await fixture(); const result = await api.prepareCalibrationMaterials(input);
  assert.equal(result.materials.length, 1); assert.deepEqual(result.materials[0].bytes, input.bytes); assert.deepEqual(result.negativeBytes, input.bytes);
  input.config.cases[0].sourceSha256 = '0'.repeat(64);
  await assert.rejects(api.prepareCalibrationMaterials(input), /CALIBRATION_SOURCE_CHANGED/);
});

test('error sanitizer exposes fixed phase and cause, never raw messages or URLs', () => {
  assert.equal(typeof api.calibrationFailure, 'function');
  const rootError = api.calibrationFailure(new Error('MATERIAL_ROOT_UNAVAILABLE'), 'materials'); assert.equal(rootError.error, 'MATERIAL_ROOT_UNAVAILABLE'); assert.equal(rootError.phase, 'materials'); assert.equal(rootError.external_calls_started, false);
  const raw = api.calibrationFailure(new Error('credential=https://private sk-secret'), 'execute'); assert.equal(raw.error, 'P4_CLOSEOUT_FAILED'); assert.equal(raw.external_calls_started, null); assert.equal(JSON.stringify(raw).includes('sk-secret'), false);
});

test('preflight CLI works without a key and reports material readiness rather than sending a request', () => {
  const result = spawnSync(process.execPath, ['scripts/pilot-p4-closeout.mjs', '--preflight'], { encoding: 'utf8', env: { ...process.env, IMAGE_API_KEY: '', VISION_API_KEY: '' } });
  const output = JSON.parse(result.stdout || result.stderr);
  assert.notEqual(output.error, 'INVALID_ARGUMENT'); assert.notEqual(output.error, 'API_KEY_REQUIRED'); assert.equal(output.external_calls_started, false);
  if (result.status === 0) { assert.equal(output.materials_ready, true); assert.equal(output.batch_permitted, false); }
  else assert.ok(['MATERIAL_ROOT_UNAVAILABLE', 'MATERIAL_FILE_MISSING', 'MATERIAL_CHANGED', 'CALIBRATION_SOURCE_CHANGED'].includes(output.error));
});
