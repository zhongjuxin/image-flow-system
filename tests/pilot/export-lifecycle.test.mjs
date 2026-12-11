import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, access, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { PilotLedger } from '../../lib/pilot/ledger.mjs';
import { PilotRunner } from '../../lib/pilot/runner.mjs';
import { FakeImageProvider } from '../../lib/pilot/providers/fake.mjs';
import { buildPilotTasks } from '../../lib/pilot/tasks.mjs';
import * as exporter from '../../lib/pilot/export.mjs';
async function setup(t) {
  const directory = resolve('runtime-data/p2-tests', randomUUID()); await mkdir(directory, { recursive: true });
  const ledger = new PilotLedger(resolve(directory, 'ledger.sqlite')); t.after(() => ledger.close());
  ledger.register(await buildPilotTasks({ count: 3 }));
  await new PilotRunner({ ledger, provider: new FakeImageProvider(), runDirectory: directory }).runAll();
  for (const row of ledger.pageArtifacts().items) ledger.review({ artifactId: row.artifact_id, revision: row.revision, decision: 'approve', actor: 'owner', reason: 'fixture', operationId: randomUUID() });
  return { directory, ledger };
}

test('publish is completed only after files verify; unified verification checks current ledger revisions', async (t) => {
  const run = await setup(t); assert.equal(typeof exporter.verifyExportForUse, 'function', 'Missing unified validity gate');
  const result = await exporter.exportPilot(run);
  const verified = await exporter.verifyExportForUse({ ...run, exportId: result.export_id });
  assert.equal(verified.count, 3); assert.equal(verified.training_eligible, false);
  const row = run.ledger.pageArtifacts().items[0];
  run.ledger.review({ artifactId: row.artifact_id, revision: row.revision, decision: 'revoke', actor: 'owner', reason: 'retracted', operationId: randomUUID() });
  await assert.rejects(exporter.verifyExportForUse({ ...run, exportId: result.export_id }), /EXPORT_REVOKED/);
  await exporter.syncRevokedExports(run);
  await access(resolve(result.directory, 'REVOKED.json'));
  await assert.rejects(exporter.verifyPilotExport(result.directory), /EXPORT_REVOKED/);
});

test('crash before COMPLETE leaves a recoverable publishing job and never a usable package', async (t) => {
  const run = await setup(t); assert.equal(typeof exporter.recoverPilotExport, 'function', 'Missing export recovery');
  const id = `recover-${randomUUID()}`;
  await assert.rejects(exporter.exportPilot({ ...run, exportId: id, shardSize: 1, checkpoint: ({ phase }) => { if (phase === 'before_complete') throw new Error('SIMULATED_CRASH'); } }), /SIMULATED_CRASH/);
  assert.notEqual(run.ledger.exportInfo(id).state, 'completed');
  const directory = resolve(run.directory, 'exports', id);
  await assert.rejects(exporter.verifyExportForUse({ ...run, exportId: id }), /EXPORT_INCOMPLETE/);
  const recovered = await exporter.recoverPilotExport({ ...run, exportId: id });
  assert.equal(recovered.count, 3); assert.equal(run.ledger.exportInfo(id).state, 'completed');
  assert.equal((await exporter.verifyExportForUse({ ...run, exportId: id })).count, 3);
});

test('partial shard resumes same frozen cohort without overwriting unknown files', async (t) => {
  const run = await setup(t); assert.equal(typeof exporter.recoverPilotExport, 'function', 'Missing export recovery');
  const id = `partial-${randomUUID()}`;
  await assert.rejects(exporter.exportPilot({ ...run, exportId: id, shardSize: 1, checkpoint: ({ phase }) => { if (phase === 'shard_published') throw new Error('SIMULATED_CRASH'); } }), /SIMULATED_CRASH/);
  const directory = resolve(run.directory, 'exports', id); const before = await readFile(resolve(directory, 'shard-000001/manifest.jsonl'));
  const restored = await exporter.recoverPilotExport({ ...run, exportId: id });
  assert.equal(restored.count, 3); assert.deepEqual(await readFile(resolve(directory, 'shard-000001/manifest.jsonl')), before);
  assert.equal(run.ledger.exportPage(id).length, 3);
});

test('recovery refuses unknown files and never replaces their bytes', async (t) => {
  const run = await setup(t); const exportId = `conflict-${randomUUID()}`;
  await assert.rejects(exporter.exportPilot({ ...run, exportId, shardSize: 1, checkpoint: ({ phase }) => { if (phase === 'shard_published') throw new Error('SIMULATED_CRASH'); } }), /SIMULATED_CRASH/);
  const directory = resolve(run.directory, 'exports', exportId); await mkdir(resolve(directory, 'shard-000002'));
  const path = resolve(directory, 'shard-000002/manifest.jsonl'); await writeFile(path, 'unknown file');
  await assert.rejects(exporter.recoverPilotExport({ ...run, exportId }), /EXPORT_FILE_CONFLICT/);
  assert.equal(await readFile(path, 'utf8'), 'unknown file'); assert.notEqual(run.ledger.exportInfo(exportId).state, 'completed');
});

test('crash after COMPLETE but before database completion remains unusable and recovers', async (t) => {
  const run = await setup(t); const exportId = `after-${randomUUID()}`;
  await assert.rejects(exporter.exportPilot({ ...run, exportId, checkpoint: ({ phase }) => { if (phase === 'after_complete') throw new Error('SIMULATED_CRASH'); } }), /SIMULATED_CRASH/);
  await assert.rejects(exporter.verifyExportForUse({ ...run, exportId }), /EXPORT_INCOMPLETE/);
  assert.equal((await exporter.recoverPilotExport({ ...run, exportId })).count, 3);
});

test('real export process kills recover both a shard checkpoint and a published COMPLETE', async (t) => {
  for (const phase of ['shard_published', 'after_complete']) {
    const run = await setup(t); const exportId = `kill-${randomUUID()}`;
    const child = fork(resolve('tests/pilot/helpers/p2-export-worker.mjs'), [run.directory, exportId, phase], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let diagnostics = ''; child.stderr.on('data', (bytes) => { diagnostics += bytes; });
    t.after(() => { if (child.exitCode === null && !child.killed) child.kill('SIGKILL'); });
    await Promise.race([once(child, 'message'), once(child, 'exit').then(([code]) => { throw new Error(`Child exited ${code}: ${diagnostics}`); }), new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('EXPORT_CHILD_TIMEOUT')), 10000); timer.unref(); })]);
    const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
    await assert.rejects(exporter.verifyExportForUse({ ...run, exportId }), /EXPORT_INCOMPLETE/);
    assert.equal((await exporter.recoverPilotExport({ ...run, exportId })).count, 3); assert.equal(run.ledger.stats().requestCount, 3);
  }
});

test('revocation during publishing cannot be repaired back into completed', async (t) => {
  const run = await setup(t); assert.equal(typeof exporter.recoverPilotExport, 'function', 'Missing export recovery');
  const id = `revoked-${randomUUID()}`;
  await assert.rejects(exporter.exportPilot({ ...run, exportId: id, checkpoint: ({ phase }) => { if (phase === 'before_complete') { const a = run.ledger.pageArtifacts().items[0]; run.ledger.review({ artifactId: a.artifact_id, revision: a.revision, decision: 'revoke', actor: 'owner', reason: 'during publish', operationId: randomUUID() }); throw new Error('SIMULATED_CRASH'); } } }), /SIMULATED_CRASH/);
  await assert.rejects(exporter.recoverPilotExport({ ...run, exportId: id }), /EXPORT_REVOKED/);
  assert.equal(run.ledger.exportInfo(id).state, 'revoked');
});
