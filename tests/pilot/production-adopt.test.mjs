import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { makePng } from '../../scripts/build-fixtures.mjs';
import { PilotLedger } from '../../lib/pilot/ledger.mjs';
const adoptModule = await import('../../lib/pilot/adopt-probe.mjs').catch(() => ({}));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function probe(t, { output = makePng(1), declared = null, ok = true } = {}) {
  const directory = resolve('runtime-data/production-tests', randomUUID()); await mkdir(directory, { recursive: true });
  const workspace = resolve(directory, 'probe-x'); await mkdir(workspace);
  await writeFile(resolve(workspace, 'output.png'), output); await writeFile(resolve(workspace, 'source.png'), makePng());
  await writeFile(resolve(workspace, 'result.json'), JSON.stringify({ ok, state: ok ? 'stored' : 'unknown', mode: 'production_probe', probe_id: 'probe-x', instruction: '将背景改为纯灰色，保持主体的形状、颜色和位置不变。', model: 'gpt-image-2.5-sunburst', request_reserved: true, api_call_permitted: true, training_eligible: false, source_sha256: sha(makePng()), output_sha256: declared ?? sha(output), output_bytes: output.length }));
  return { directory, workspace };
}

test('a run is simulated by default and its mode is locked once requests are counted', async (t) => {
  const directory = resolve('runtime-data/production-tests', randomUUID()); await mkdir(directory, { recursive: true });
  const ledger = new PilotLedger(resolve(directory, 'ledger.sqlite')); t.after(() => ledger.close());
  assert.equal(ledger.stats().mode, 'simulation_only');
  assert.equal(typeof ledger.setMode, 'function', 'Missing explicit run mode switch');
  ledger.setMode('production'); assert.equal(ledger.stats().mode, 'production');
  assert.throws(() => ledger.setMode('simulation_only'), /MODE_LOCKED|INVALID_MODE/);
});

test('adopting a real probe stores verified bytes as a production artifact and counts exactly one request', async (t) => {
  assert.equal(typeof adoptModule.adoptProbe, 'function', 'Missing real probe adoption');
  const { directory, workspace } = await probe(t);
  const ledger = new PilotLedger(resolve(directory, 'ledger.sqlite')); t.after(() => ledger.close());
  const result = await adoptModule.adoptProbe({ directory, ledger, probeDirectory: workspace });
  assert.equal(result.mode, 'production'); assert.equal(result.training_eligible, false); assert.equal(result.request_count, 1);
  const artifact = ledger.artifact(result.artifact_id);
  assert.equal(artifact.mode, 'production'); assert.equal(artifact.attempt_id, result.attempt_id); assert.equal(artifact.sha256, sha(makePng(1)));
  assert.deepEqual(await readFile(resolve(directory, artifact.path)), makePng(1));
  assert.equal(ledger.stats().requestCount, 1); assert.equal(ledger.stats().mode, 'production');
});

test('adoption refuses tampered output and unverified probe results', async (t) => {
  const first = await probe(t, { declared: 'f'.repeat(64) });
  const ledgerA = new PilotLedger(resolve(first.directory, 'ledger.sqlite')); t.after(() => ledgerA.close());
  await assert.rejects(adoptModule.adoptProbe({ directory: first.directory, ledger: ledgerA, probeDirectory: first.workspace }), /PROBE_HASH_MISMATCH/);
  assert.equal(ledgerA.stats().attempts, 0);
  const second = await probe(t, { ok: false });
  const ledgerB = new PilotLedger(resolve(second.directory, 'ledger.sqlite')); t.after(() => ledgerB.close());
  await assert.rejects(adoptModule.adoptProbe({ directory: second.directory, ledger: ledgerB, probeDirectory: second.workspace }), /PROBE_NOT_SUCCESSFUL/);
});

test('adopted real data exports with production labels and still denies training eligibility', async (t) => {
  const { directory, workspace } = await probe(t);
  const ledger = new PilotLedger(resolve(directory, 'ledger.sqlite')); t.after(() => ledger.close());
  const adopted = await adoptModule.adoptProbe({ directory, ledger, probeDirectory: workspace });
  ledger.review({ artifactId: adopted.artifact_id, revision: 1, decision: 'approve', actor: 'local-owner', reason: 'P3 acceptance', operationId: randomUUID() });
  const { exportPilot, verifyExportForUse } = await import('../../lib/pilot/export.mjs');
  const pkg = await exportPilot({ directory, ledger });
  const manifest = await readFile(resolve(pkg.directory, 'shard-000001/manifest.jsonl'), 'utf8');
  const row = JSON.parse(manifest.trim());
  assert.equal(row.mode, 'production'); assert.equal(row.training_eligible, false); assert.equal(row.model, 'gpt-image-2.5-sunburst');
  const complete = JSON.parse(await readFile(resolve(pkg.directory, 'COMPLETE.json'), 'utf8')); assert.equal(complete.mode, 'production');
  assert.equal((await verifyExportForUse({ directory, ledger, exportId: pkg.export_id })).count, 1);
});
