import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { BudgetAccount } from '../../lib/production/domain/budget.mjs';
import { PilotLedger } from '../../lib/pilot/ledger.mjs';
import { PilotRunner } from '../../lib/pilot/runner.mjs';
import { FakeImageProvider } from '../../lib/pilot/providers/fake.mjs';
import { buildPilotTasks } from '../../lib/pilot/tasks.mjs';
import { adoptProbe } from '../../lib/pilot/adopt-probe.mjs';
import { exportPilot, verifyExportForUse } from '../../lib/pilot/export.mjs';
import { makePng } from '../../scripts/build-fixtures.mjs';
import { deflateSync } from 'node:zlib';
import { crc32 } from '../../lib/files.mjs';
import { parseImageResponse } from '../../lib/pilot/providers/images-protocol.mjs';
import { SecureHttpsTransport } from '../../lib/pilot/providers/secure-transport.mjs';
import { checkModelVisibility } from '../../lib/pilot/model-preflight.mjs';
const sha = (value) => createHash('sha256').update(value).digest('hex');
async function setup(t) {
  const directory = resolve('runtime-data/audit-regression-tests', randomUUID()); await mkdir(directory, { recursive: true });
  const ledger = new PilotLedger(resolve(directory, 'ledger.sqlite')); t.after(() => ledger.close());
  return { directory, ledger };
}

test('legal multi-megabyte PNG base64 parses without recursive regexp failure', () => {
  const width = 1400; const pixels = Buffer.alloc((width * 3 + 1) * width); let state = 12345;
  for (let y = 0; y < width; y++) for (let x = 1; x <= width * 3; x++) { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; pixels[y * (width * 3 + 1) + x] = state & 255; }
  function chunk(type, data) { const name = Buffer.from(type); const out = Buffer.alloc(data.length + 12); out.writeUInt32BE(data.length); name.copy(out, 4); data.copy(out, 8); out.writeUInt32BE(crc32(Buffer.concat([name, data])), data.length + 8); return out; }
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(width, 4); header[8] = 8; header[9] = 2;
  const bytes = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
  assert.ok(bytes.length > 5 * 1024 * 1024);
  assert.deepEqual(parseImageResponse({ data: [{ b64_json: bytes.toString('base64') }] }).bytes, bytes);
  assert.throws(() => parseImageResponse({ data: [{ b64_json: '!!!!' }] }), /INVALID_BASE64/);
});

test('model preflight sends authentication through controlled GET without redirect forwarding', async () => {
  const calls = []; const transport = new SecureHttpsTransport({ allowedHosts: ['fixture.example'], lookup: async () => [{ address: '8.8.8.8', family: 4 }], exchange: async (request) => { calls.push(request); return { status: 200, headers: {}, bytes: Buffer.from('{"data":[{"id":"image-fixture"}]}') }; } });
  const result = await checkModelVisibility({ config: { baseUrl: 'https://fixture.example/v1', model: 'image-fixture' }, apiKey: 'fixture-only', transport });
  assert.equal(result.visible, true); assert.equal(calls[0].headers.authorization, 'Bearer fixture-only');
});

test('released reservations cannot be settled or increase available money', () => {
  const account = new BudgetAccount({ limitMicros: 100, currency: 'USD' });
  account.reserve('one', 80); account.release('one', { confirmedNotAccepted: true });
  assert.throws(() => account.settle('one', 50), /NOT_RESERVED|ALREADY_RELEASED/);
  assert.equal(account.reservedMicros, 0); assert.equal(account.availableMicros, 100);
});

test('simulation provider cannot reserve a production request', async (t) => {
  const { directory, ledger } = await setup(t); ledger.setMode('production');
  ledger.register(await buildPilotTasks({ count: 1 })); const provider = new FakeImageProvider();
  await assert.rejects(new PilotRunner({ ledger, provider, runDirectory: directory }).runAll(), /MODE_MISMATCH/);
  assert.equal(ledger.stats().requestCount, 0); assert.equal(provider.acceptedCount, 0);
  const attempt = ledger.createAttempt(ledger.pageTasks().items[0]);
  assert.throws(() => ledger.reserveSubmission(attempt.attempt_id), /PRODUCTION_SUBMISSION_DISABLED/);
});

test('probe adoption preserves actual instruction, resumes publication and counts each probe once', async (t) => {
  const { directory, ledger } = await setup(t); const workspace = resolve(directory, 'probe-original'); await mkdir(workspace);
  const source = makePng(); const output = makePng(1); const instruction = '仅移除目标螺栓，其余保留。';
  await writeFile(resolve(workspace, 'source.png'), source); await writeFile(resolve(workspace, 'output.png'), output);
  await writeFile(resolve(workspace, 'result.json'), JSON.stringify({ ok: true, state: 'stored', mode: 'production_probe', probe_id: 'probe-original', model: 'image-fixture', instruction, request_reserved: true, source_sha256: sha(source), output_sha256: sha(output), output_bytes: output.length }));
  await assert.rejects(adoptProbe({ directory, ledger, probeDirectory: workspace, checkpoint: () => { throw Error('INTERRUPTED'); } }), /INTERRUPTED/);
  const adopted = await adoptProbe({ directory, ledger, probeDirectory: workspace });
  assert.equal(ledger.artifact(adopted.artifact_id).instruction, instruction);
  assert.equal(ledger.stats().requestCount, 1);
  assert.deepEqual(await adoptProbe({ directory, ledger, probeDirectory: workspace }), adopted);
  assert.equal(ledger.stats().requestCount, 1);
});

test('export validity binds package mode, model and COMPLETE to trusted ledger', async (t) => {
  const { directory, ledger } = await setup(t); ledger.register(await buildPilotTasks({ count: 1 }));
  await new PilotRunner({ ledger, provider: new FakeImageProvider(), runDirectory: directory }).runAll();
  const artifact = ledger.pageArtifacts().items[0]; ledger.review({ artifactId: artifact.artifact_id, revision: 1, decision: 'approve', actor: 'fixture', reason: 'test only', operationId: randomUUID() });
  const pkg = await exportPilot({ directory, ledger }); const path = resolve(pkg.directory, 'COMPLETE.json');
  const complete = JSON.parse(await readFile(path, 'utf8')); complete.mode = 'production';
  const shard = complete.shards[0]; const manifestPath = resolve(pkg.directory, shard.path, 'manifest.jsonl');
  const rows = (await readFile(manifestPath, 'utf8')).trim().split('\n').map(JSON.parse);
  for (const row of rows) row.mode = 'production';
  const manifest = rows.map((row) => JSON.stringify(row) + '\n').join(''); await writeFile(manifestPath, manifest); shard.manifest_sha256 = sha(manifest);
  const csvPath = resolve(pkg.directory, shard.path, 'manifest.csv'); const csv = (await readFile(csvPath, 'utf8')).replaceAll('simulation_only', 'production');
  await writeFile(csvPath, csv); shard.csv_sha256 = sha(csv);
  await writeFile(path, JSON.stringify(complete));
  await assert.rejects(verifyExportForUse({ directory, ledger, exportId: pkg.export_id }), /INVALID_LINEAGE|INTEGRITY_MISMATCH/);
});
