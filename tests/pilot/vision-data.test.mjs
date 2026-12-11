import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { makePng } from '../../scripts/build-fixtures.mjs';
const data = await import('../../lib/pilot/vision/dataset.mjs').catch(() => ({}));

async function fixture() {
  const home = resolve('runtime-data/vision-data-tests', randomUUID()); const sources = resolve(home, 'sources'); const references = resolve(home, 'references');
  async function put(base, category, name, index) { await mkdir(resolve(base, category), { recursive: true }); await writeFile(resolve(base, category, name), makePng(index)); }
  await put(sources, '螺栓松动', 'group_000220.png', 0); await put(sources, '螺栓松动', 'group_000220_mini.png', 1);
  await put(sources, '部件形变', 'group_000313.png', 2); await put(sources, '裂纹', 'group_000313.png', 2);
  await put(references, '螺栓松动', 'group 000220loosing_bolt_target01_v01.png', 0);
  await put(references, '螺栓松动', 'group000220_mini_loosing_bolt_target01__v01.png', 1);
  await put(references, '部件变形', 'group 000313component_deformation_target01_v01.png', 2);
  await put(references, '漏油', 'group 000999oil_leak_target01_v01.png', 0);
  await put(references, '裂纹', 'group 000313loosing_bolt_target01_v01.png', 2);
  return { home, sources, references };
}

test('data-one indexing respects crop identity, category aliases and same-source grouping', async () => {
  assert.equal(typeof data.indexDataset, 'function', 'Missing read-only dataset index'); const dirs = await fixture();
  const index = await data.indexDataset({ sourceRoot: dirs.sources, referenceRoot: dirs.references });
  assert.equal(index.sources.length, 4); assert.equal(index.references.length, 5);
  const mini = index.references.find((r) => r.name.includes('_mini_')); const normal = index.references.find((r) => r.name.startsWith('group 000220'));
  assert.equal(index.sources.find((r) => r.id === mini.source_id).name, 'group_000220_mini.png');
  assert.equal(index.sources.find((r) => r.id === normal.source_id).name, 'group_000220.png');
  assert.equal(index.sources.find((r) => r.id === mini.source_id).source_group_id, index.sources.find((r) => r.id === normal.source_id).source_group_id);
  const duplicated = index.sources.filter((r) => r.identity.group === '000313'); assert.equal(duplicated[0].source_group_id, duplicated[1].source_group_id);
  const alias = index.references.find((r) => r.category === '部件形变'); assert.equal(alias.pair_status, 'filename_candidate'); assert.equal(alias.instruction, null); assert.equal(alias.human_label.provenance, 'user_reported_accepted');
  const conflict = index.references.find((r) => r.category === '裂纹'); assert.equal(conflict.pair_status, 'category_conflict'); assert.equal(conflict.source_id, null);
  assert.equal(index.references.find((r) => r.identity.group === '000999').pair_status, 'unmatched');
  assert.equal(index.batch_permitted, false); assert.equal(index.external_upload_authorized, false);
  assert.equal((await readdir(dirs.home)).length, 2);
});

test('index is deterministic and reflects changes without overwriting a previous snapshot', async () => {
  const dirs = await fixture(); const options = { sourceRoot: dirs.sources, referenceRoot: dirs.references };
  const before = await data.indexDataset(options); const same = await data.indexDataset(options); assert.equal(before.dataset_id, same.dataset_id);
  await writeFile(resolve(dirs.sources, '螺栓松动/group_000220.png'), makePng(2));
  assert.notEqual((await data.indexDataset(options)).dataset_id, before.dataset_id);
  assert.equal(before.sources.find((r) => r.name === 'group_000220.png').sha256, same.sources.find((r) => r.name === 'group_000220.png').sha256);
});

test('snapshot path/hash binding refuses stale material before use and does not infer pairing confirmation', async () => {
  const dirs = await fixture(); const index = await data.indexDataset({ sourceRoot: dirs.sources, referenceRoot: dirs.references }); const source = index.sources[0];
  assert.equal(source.pairing_confirmed, false); assert.equal((await data.readIndexedImage(source)).length, makePng().length);
  await writeFile(source.path, makePng(1)); if (source.sha256 !== (await data.indexDataset({ sourceRoot: dirs.sources, referenceRoot: dirs.references })).sources.find((s) => s.id === source.id).sha256) await assert.rejects(data.readIndexedImage(source), /MATERIAL_CHANGED/);
});

test('calibration selection is bounded and does not claim missing instructions or negative labels', async () => {
  const dirs = await fixture(); const index = await data.indexDataset({ sourceRoot: dirs.sources, referenceRoot: dirs.references });
  const selection = data.selectCalibration(index, { maxSources: 3 }); assert.ok(selection.items.length <= 3); assert.equal(selection.batch_permitted, false);
  assert.equal(selection.instruction_execution_evaluable, false); assert.equal(selection.false_accept_rate_evaluable, false);
  assert.throws(() => data.selectCalibration(index, { maxSources: 100 }), /INVALID_CALIBRATION_LIMIT/);
});
