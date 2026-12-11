import { root } from './common.mjs';
import { PilotService } from '../lib/pilot/service.mjs';
import { loadP5Batch, preflightP5Batch, p5BatchStatus, runP5Batch } from '../lib/pilot/p5-batch.mjs';

function fail(code) { throw new Error(code); }
function codeOf(error) { if (error.code === 'ENOENT') return 'P5_MATERIAL_UNAVAILABLE'; return /^[A-Z][A-Z0-9_]*$/.test(error.message) ? error.message : 'P5_BATCH_FAILED'; }
let phase = 'arguments';
try {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !['--preflight', '--status', '--confirm-p5-batch', '--resume'].includes(args[0])) fail('INVALID_ARGUMENT');
  phase = 'configuration';
  const batch = await loadP5Batch({ root }); const service = new PilotService();
  if (args[0] === '--preflight') {
    phase = 'material';
    console.log(JSON.stringify(await preflightP5Batch({ root, batch, probeHome: service.probeHome }), null, 2));
  } else if (args[0] === '--status') {
    console.log(JSON.stringify(await p5BatchStatus({ batch, service }), null, 2));
  } else {
    if (!process.env.IMAGE_API_KEY || !process.env.VISION_API_KEY) fail('API_KEY_REQUIRED');
    phase = 'execute';
    const result = await runP5Batch({ batch, service, onProgress: (row) => console.log(JSON.stringify({ progress: row })) });
    console.log(JSON.stringify({ ...result, p5_batch_permitted: true, batch_permitted: false, training_eligible: false, auto_approve_permitted: false, human_review_required: result.state === 'completed' }, null, 2));
    if (result.state !== 'completed') process.exitCode = 2;
  }
} catch (error) {
  console.error(JSON.stringify({ error: codeOf(error), phase, p5_batch_permitted: false, batch_permitted: false, training_eligible: false, auto_approve_permitted: false }));
  process.exitCode = 2;
}
