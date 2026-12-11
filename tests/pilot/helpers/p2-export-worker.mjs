import { resolve } from 'node:path';
import { PilotLedger } from '../../../lib/pilot/ledger.mjs';
import { exportPilot } from '../../../lib/pilot/export.mjs';

const [directory, exportId, phase] = process.argv.slice(2);
const ledger = new PilotLedger(resolve(directory, 'ledger.sqlite'));
try {
  await exportPilot({ directory, ledger, exportId, shardSize: 1, checkpoint: async (point) => {
    if (point.phase !== phase) return;
    process.send({ phase: point.phase });
    await new Promise(() => {});
  } });
} finally { ledger.close(); }
