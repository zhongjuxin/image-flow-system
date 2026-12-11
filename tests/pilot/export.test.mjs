import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PilotLedger } from '../../lib/pilot/ledger.mjs';
import { PilotRunner } from '../../lib/pilot/runner.mjs';
import { FakeImageProvider } from '../../lib/pilot/providers/fake.mjs';
import { buildPilotTasks } from '../../lib/pilot/tasks.mjs';

const module = await import('../../lib/pilot/export.mjs').catch(() => ({}));
async function setup(t) {
  assert.equal(typeof module.exportPilot, 'function', 'Missing paginated export');
  const directory = resolve('runtime-data/pilot-tests', randomUUID()); await mkdir(directory, { recursive: true });
  const ledger = new PilotLedger(resolve(directory, 'ledger.sqlite')); t.after(() => ledger.close());
  ledger.register(await buildPilotTasks({ count: 5 }));
  await new PilotRunner({ ledger, provider: new FakeImageProvider(), runDirectory: directory, maxRequests: 5 }).runAll();
  for (const [i, a] of ledger.pageArtifacts().items.entries()) if (i < 3) ledger.review({ artifactId: a.artifact_id, revision: a.revision, decision: i < 2 ? 'approve' : 'reject', actor: 'local-owner', reason: 'fixture path', operationId: randomUUID() });
  return { directory, ledger };
}

test('export shards include approved revisions only and keep simulation ineligible', async (t) => {
  const { directory, ledger } = await setup(t);
  const result = await module.exportPilot({ directory, ledger, shardSize: 1 });
  assert.equal(result.count, 2); assert.equal(result.shards, 2); assert.equal(result.training_eligible, false);
  const check = await module.verifyPilotExport(result.directory);
  assert.equal(check.count, 2);
  assert.equal(ledger.exportInfo(result.export_id).state, 'completed');
  const manifest = await readFile(resolve(result.directory, 'shard-000001/manifest.jsonl'), 'utf8');
  const row = JSON.parse(manifest.trim()); assert.equal(row.training_eligible, false); assert.ok(row.source_sha256 && row.target_sha256 && row.review_id);
  assert.ok((await stat(resolve(result.directory, 'shard-000001', row.source_path))).isFile());
});

test('approved exports larger than a page are complete, never silently truncated at 200', async (t) => {
  assert.equal(typeof module.exportPilot, 'function');
  const directory = resolve('runtime-data/pilot-tests', randomUUID()); await mkdir(directory, { recursive: true });
  const ledger = new PilotLedger(resolve(directory, 'ledger.sqlite')); t.after(() => ledger.close());
  ledger.register(await buildPilotTasks({ count: 205 }));
  await new PilotRunner({ ledger, provider: new FakeImageProvider(), runDirectory: directory, maxRequests: 205 }).runAll();
  let cursor = '';
  while (true) {
    const page = ledger.pageArtifacts({ cursor, limit: 50 });
    for (const row of page.items) ledger.review({ artifactId: row.artifact_id, revision: row.revision, decision: 'approve', actor: 'test-verifier', reason: 'fixture path only', operationId: randomUUID() });
    if (!page.nextCursor) break; cursor = page.nextCursor;
  }
  const exported = await module.exportPilot({ directory, ledger, shardSize: 100 });
  assert.equal(exported.count, 205); assert.equal(exported.shards, 3);
  assert.equal((await module.verifyPilotExport(exported.directory)).count, 205);
});

test('tampered output or export blocks validation and revoked reviews revoke the package', async (t) => {
  const { directory, ledger } = await setup(t);
  const first = ledger.pageArtifacts({ status: 'approved' }).items[0];
  const output = resolve(directory, first.path); const original = await readFile(output);
  await writeFile(output, 'tampered');
  await assert.rejects(module.exportPilot({ directory, ledger }), /IMAGE|PNG|HASH/);
  await writeFile(output, original);
  const result = await module.exportPilot({ directory, ledger });
  ledger.review({ artifactId: first.artifact_id, revision: first.revision, decision: 'revoke', actor: 'local-owner', reason: 'retracted', operationId: randomUUID() });
  assert.equal(ledger.exportInfo(result.export_id).state, 'revoked');
  const complete = JSON.parse(await readFile(resolve(result.directory, 'COMPLETE.json'), 'utf8'));
  await writeFile(resolve(result.directory, complete.shards[0].path, 'manifest.csv'), 'modified');
  await assert.rejects(module.verifyPilotExport(result.directory), /INTEGRITY/);
});
