import { resolve } from 'node:path';
import { root } from './common.mjs';
import { singleStatus, retrySingleReview } from '../lib/pilot/single.mjs';
import { SecureHttpsTransport } from '../lib/pilot/providers/secure-transport.mjs';

function fail(code) { throw new Error(code); }
function codeOf(error) { return /^[A-Z][A-Z0-9_]*$/.test(error.message) ? error.message : 'REVIEW_RETRY_FAILED'; }
let phase = 'arguments';
try {
  const argv = process.argv.slice(2); const input = {}; let confirm = false;
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--confirm') { confirm = true; continue; }
    if (!['--run-id', '--reason', '--operation-id'].includes(key) || input[key] || !argv[i + 1] || argv[i + 1].startsWith('--')) fail('INVALID_ARGUMENT');
    input[key] = argv[++i];
  }
  if (!confirm || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(input['--run-id'] ?? '') || !input['--reason']?.trim() || input['--reason'].length > 2000 || !/^[A-Za-z0-9_-]{1,100}$/.test(input['--operation-id'] ?? '')) fail('INVALID_ARGUMENT');
  if (!process.env.VISION_API_KEY) fail('API_KEY_REQUIRED');
  phase = 'configuration';
  const home = resolve(root, 'runtime-data/pilot', input['--run-id']);
  const status = await singleStatus(home);
  const transport = new SecureHttpsTransport({ allowedHosts: status.contract.generation.allowedHosts, timeoutMs: 120000 });
  phase = 'execute';
  const result = await retrySingleReview({ home, transport, operationId: input['--operation-id'], reason: input['--reason'], confirm: true, controlHome: resolve(root, 'runtime-data/pilot-real') });
  console.log(JSON.stringify(result, null, 2));
  if (result.reason_code === 'REVIEW_CALL_FAILED') process.exitCode = 2;
} catch (error) {
  console.error(JSON.stringify({ error: codeOf(error), phase, approved: false, batch_permitted: false, training_eligible: false }));
  process.exitCode = 2;
}
