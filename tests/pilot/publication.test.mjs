import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, readdir, link } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { makePng } from '../../scripts/build-fixtures.mjs';
const module = await import('../../lib/pilot/publication.mjs').catch(() => ({}));

async function setup() { assert.equal(typeof module.publishImage, 'function', 'Missing safe image publisher'); const directory = resolve('runtime-data/p1-tests', randomUUID()); await mkdir(directory, { recursive: true }); return directory; }
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('write staging, sync, publish exclusively, and replay matching image', async () => {
  const directory = await setup(); const bytes = makePng(); const options = { directory, attemptId: 'attempt-one', bytes, assertLease: () => {} };
  const first = await module.publishImage(options); assert.equal(first.sha256, digest(bytes));
  assert.equal((await module.publishImage(options)).sha256, first.sha256);
  assert.deepEqual(await readFile(resolve(directory, 'outputs/attempt-one.png')), bytes);
});

test('interrupted owned staging file is quarantined, never mistaken for a completed image', async () => {
  const directory = await setup(); await mkdir(resolve(directory, 'outputs/.staging'), { recursive: true });
  await writeFile(resolve(directory, 'outputs/.staging/attempt-one.part'), 'partial');
  const result = await module.publishImage({ directory, attemptId: 'attempt-one', bytes: makePng(), assertLease: () => {} });
  assert.equal(result.sha256, digest(makePng()));
  const quarantined = await readdir(resolve(directory, 'outputs/.quarantine'));
  assert.equal(quarantined.length, 1);
  assert.equal(await readFile(resolve(directory, 'outputs/.quarantine', quarantined[0]), 'utf8'), 'partial');
});

test('already published image survives crash before registration and is reused exactly', async () => {
  const directory = await setup(); const bytes = makePng(1);
  await module.publishImage({ directory, attemptId: 'attempt-one', bytes, assertLease: () => {} });
  assert.equal((await module.publishImage({ directory, attemptId: 'attempt-one', bytes, assertLease: () => {} })).sha256, digest(bytes));
});

test('unknown final file is never overwritten and a stale lease cannot publish', async () => {
  const directory = await setup(); await mkdir(resolve(directory, 'outputs'), { recursive: true });
  await writeFile(resolve(directory, 'outputs/attempt-one.png'), 'user content');
  await assert.rejects(module.publishImage({ directory, attemptId: 'attempt-one', bytes: makePng(), assertLease: () => {} }), /OUTPUT_CONFLICT/);
  assert.equal(await readFile(resolve(directory, 'outputs/attempt-one.png'), 'utf8'), 'user content');
  await assert.rejects(module.publishImage({ directory, attemptId: 'attempt-two', bytes: makePng(), assertLease: () => { throw new Error('LEASE_LOST'); } }), /LEASE_LOST/);
  await assert.rejects(readFile(resolve(directory, 'outputs/attempt-two.png')), { code: 'ENOENT' });
});
