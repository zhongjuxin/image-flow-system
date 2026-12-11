import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root } from './common.mjs';
import { SecureHttpsTransport } from '../lib/pilot/providers/secure-transport.mjs';
import { evaluateProductionGate } from '../lib/pilot/providers/production-gate.mjs';
import { parseProbeArgs, readProbeSource, runRealProbe, resumeRealProbe, ProbeLedger } from '../lib/pilot/real-probe.mjs';
import { checkModelVisibility } from '../lib/pilot/model-preflight.mjs';

try {
  const options = parseProbeArgs(process.argv.slice(2));
  const config = JSON.parse(await readFile(resolve(root, options['--config'] ?? 'config/pilot-provider.json'), 'utf8'));
  if (['--resume', '--reconcile', '--models-only', '--confirm-real-call'].filter((key) => options[key]).length > 1) throw new Error('INVALID_ARGUMENT');
  const recoveryOnly = options['--resume'] || options['--reconcile'];
  const gate = recoveryOnly ? { ok: true } : evaluateProductionGate({ config, env: process.env });
  if (!gate.ok) { console.error(JSON.stringify({ error: gate.code, api_call_permitted: false })); process.exitCode = 2; }
  else {
    const transport = new SecureHttpsTransport({ allowedHosts: config.allowedHosts, timeoutMs: 60000 });
    if (options['--resume']) {
      console.log(JSON.stringify(await resumeRealProbe({ home: resolve(root, 'runtime-data/pilot-real'), config, probeId: options['--resume'], transport }), null, 2));
    } else if (options['--reconcile']) {
      const path = resolve(root, options['--reconcile']);
      const { relative, isAbsolute } = await import('node:path'); const rel = relative(resolve(root, 'runtime-data'), path);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('SOURCE_PATH_NOT_ALLOWED');
      const input = JSON.parse(await readFile(path, 'utf8')); const ledger = new ProbeLedger(resolve(root, 'runtime-data/pilot-real'));
      try {
        const { recovery, ...evidence } = input;
        if (recovery) ledger.attachRecovery(input.probeId, recovery, { actor: input.actor, reason: input.reason, evidenceRef: input.evidenceRef, operationId: `${input.operationId}-result` });
        const result = ledger.reconcile(evidence); console.log(JSON.stringify({ state: result.state, training_eligible: false, generation_requests: 0 }));
      } finally { ledger.close(); }
    } else if (options['--models-only']) {
      const result = await checkModelVisibility({ config, apiKey: process.env.IMAGE_API_KEY, transport });
      console.log(JSON.stringify(result, null, 2)); if (result.visible === false) process.exitCode = 3;    } else if (!options['--confirm-real-call']) {
      console.error(JSON.stringify({ error: 'CONFIRMATION_REQUIRED', api_call_permitted: false })); process.exitCode = 2;
    } else {
      const source = await readProbeSource(options['--source']);
      const result = await runRealProbe({ home: resolve(root, 'runtime-data/pilot-real'), config, apiKey: process.env.IMAGE_API_KEY, source, transport });
      if (result.ok) console.log(JSON.stringify(result, null, 2));
      else { console.error(JSON.stringify({ ...result, error: result.code })); process.exitCode = 1; }
    }
  }
} catch (error) {
  const allowed = ['INVALID_ARGUMENT', 'SOURCE_PATH_NOT_ALLOWED', 'SOURCE_TOO_LARGE', 'REQUEST_CAP_REACHED', 'PROBE_CONFIG_CHANGED', 'UPLOAD_NOT_AUTHORIZED', 'UNSAFE_PROBE_DIRECTORY', 'UNSAFE_PROBE_DATABASE', 'PROBE_NOT_FOUND', 'INVALID_PROBE_ID', 'PROBE_RECOVERY_UNAVAILABLE', 'PROBE_RECOVERY_BUSY', 'PROBE_RECOVERY_CONFLICT', 'PROBE_STATE_CONFLICT', 'PROBE_HASH_MISMATCH', 'EVIDENCE_REQUIRED', 'INVALID_CONCLUSION', 'OPERATION_CONFLICT'];
  console.error(JSON.stringify({ error: allowed.includes(error.message) ? error.message : 'PROBE_FAILED' })); process.exitCode = 1;
}
