import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root } from './common.mjs';
import { openPilot } from '../lib/pilot/service.mjs';
import { exportPilot, verifyExportForUse } from '../lib/pilot/export.mjs';

const batch = JSON.parse(await readFile(resolve(root, 'config/pilot-p5-batch.json'), 'utf8'));
const rows = [];
for (const entry of batch.entries) {
  for (const variant of entry.variants) {
    const run = await openPilot(variant.runId);
    try {
      const artifact = run.ledger.pageArtifacts({ limit: 1 }).items[0];
      if (!artifact) { rows.push({ run_id: variant.runId, entry: entry.key, status: 'no_artifact' }); continue; }
      if (artifact.status !== 'approved') { rows.push({ run_id: variant.runId, entry: entry.key, status: 'not_approved', artifact_status: artifact.status }); continue; }
      const prior = run.ledger.pageExports({ limit: 20 });
      const completed = prior.find((row) => row.state === 'completed');
      if (completed) {
        try {
          const verified = await verifyExportForUse({ directory: run.directory, ledger: run.ledger, exportId: completed.export_id });
          rows.push({ run_id: variant.runId, entry: entry.key, status: 'already_exported', export_id: completed.export_id, count: verified.count, directory: resolve(run.directory, 'exports', completed.export_id) });
          continue;
        } catch { /* stale completed package: create a fresh one below */ }
      }
      const inProgress = prior.find((row) => ['frozen', 'exporting', 'publishing'].includes(row.state));
      if (inProgress) { rows.push({ run_id: variant.runId, entry: entry.key, status: 'export_in_progress', export_id: inProgress.export_id, state: inProgress.state }); continue; }
      const pkg = await exportPilot({ directory: run.directory, ledger: run.ledger });
      const verified = await verifyExportForUse({ directory: run.directory, ledger: run.ledger, exportId: pkg.export_id });
      rows.push({ run_id: variant.runId, entry: entry.key, status: 'exported', export_id: pkg.export_id, count: verified.count, directory: pkg.directory });
    } catch (error) {
      rows.push({ run_id: variant.runId, entry: entry.key, status: 'failed', error: /^[A-Z_]+$/.test(error.message) ? error.message : 'EXPORT_FAILED' });
    } finally { run.ledger.close(); }
  }
}
const counts = rows.reduce((a, row) => { a[row.status] = (a[row.status] ?? 0) + 1; return a; }, {});
console.log(JSON.stringify({ batch: batch.id, counts, rows, training_eligible: false }, null, 2));
if (rows.some((row) => ['failed', 'export_in_progress'].includes(row.status))) process.exitCode = 2;
