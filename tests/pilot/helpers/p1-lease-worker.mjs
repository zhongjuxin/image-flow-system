import { PilotLedger } from '../../../lib/pilot/ledger.mjs';
const ledger = new PilotLedger(process.argv[2]);
process.send({ ready: true });
process.once('message', () => {
  try {
    const lease = ledger.acquireRun(`worker-${process.pid}`);
    process.send({ acquired: true, lease });
  } catch (error) { process.send({ acquired: false, error: error.message }); }
  finally { ledger.close(); process.disconnect(); }
});
