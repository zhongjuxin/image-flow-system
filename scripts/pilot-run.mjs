import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { root } from './common.mjs';
import { PilotLedger } from '../lib/pilot/ledger.mjs';
import { FakeImageProvider } from '../lib/pilot/providers/fake.mjs';
import { PilotRunner } from '../lib/pilot/runner.mjs';
import { buildPilotTasks } from '../lib/pilot/tasks.mjs';
import { writeContactSheet, writeReport } from '../lib/pilot/report.mjs';
import { validRunId, openPilot, PilotService } from '../lib/pilot/service.mjs';

function args(argv) {
  const allowed = new Set(['provider', 'count', 'concurrency', 'max-requests', 'budget-micros', 'run-id', 'scenario', 'delay-ms', 'plan', 'single', 'source-id', 'category', 'instruction', 'collection', 'stage', 'fingerprint', 'reason', 'operation-id', 'confirm-upload', 'variant', 'child-run']);
  const result = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.slice(2);
    if (!argv[i]?.startsWith('--') || !allowed.has(key) || Object.hasOwn(result, key) || argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new Error('INVALID_ARGUMENT');
    result[key] = argv[i + 1];
  }
  return result;
}
function int(value, fallback, min, max) { const n = value === undefined ? fallback : Number(value); if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error('INVALID_ARGUMENT'); return n; }
let ledger;
try {
  const options = args(process.argv.slice(2));
  if (options.single) {
    const service = new PilotService(); let value; const runId = options['run-id'];
    const allowed = new Set(['single', 'run-id', 'source-id', 'category', 'instruction', 'collection', 'stage', 'fingerprint', 'reason', 'operation-id', 'confirm-upload', 'variant', 'child-run']);
    if (Object.keys(options).some((key) => !allowed.has(key))) throw new Error('INVALID_ARGUMENT');
    if (options.single === 'sources') value = await service.singleSources();
    else if (options.single === 'create') value = await service.createSingle({ runId: validRunId(runId), sourceId: options['source-id'], category: options.category, instruction: options.instruction ?? '', collection: options.collection ?? 'unassigned' });
    else if (options.single === 'status') value = await service.singleStatus(validRunId(runId));
    else if (options.single === 'approve') value = await service.approveSingle(validRunId(runId), { stage: options.stage, fingerprint: options.fingerprint, actor: 'local-owner', reason: options.reason, operationId: options['operation-id'], confirmUpload: options['confirm-upload'] === 'yes' });
    else if (options.single === 'execute') value = await service.executeSingle(validRunId(runId), { stage: options.stage });
    else if (options.single === 'resume') value = await service.resumeSingle(validRunId(runId));
    else if (options.single === 'variant') value = await service.selectVariant(validRunId(runId), { runId: validRunId(options['child-run']), variantIndex: int(options.variant, -1, 0, 4) });
    else throw new Error('INVALID_ARGUMENT');
    console.log(JSON.stringify(value, null, 2));
  } else {
  if ((options.provider ?? 'fake') !== 'fake') throw new Error('REAL_GENERATION_DISABLED_SETUP_ONLY');
  let plannedTasks = null;
  if (options.plan) {
    const plan = JSON.parse(await readFile(resolve(root, options.plan), 'utf8'));
    if (plan.mode !== 'simulation_only' || plan.api_call_permitted !== false || !Array.isArray(plan.tasks)) throw new Error('INVALID_OFFLINE_PLAN');
    plannedTasks = plan.tasks;
  }
  const count = int(options.count, plannedTasks?.length ?? 20, 1, 1000);
  if (plannedTasks && plannedTasks.length !== count) throw new Error('PLAN_COUNT_MISMATCH');
  const concurrency = int(options.concurrency, 4, 1, 8);
  const maxRequests = int(options['max-requests'], count, 1, 100000);
  const budgetMicros = int(options['budget-micros'], maxRequests, 1, Number.MAX_SAFE_INTEGER);
  const delayMs = int(options['delay-ms'], 0, 0, 1000);
  const scenario = options.scenario ?? 'ok';
  const provider = new FakeImageProvider({ scenario, delayMs });
  const runId = validRunId(options['run-id'] ?? `pilot-${Date.now()}-${randomUUID().slice(0, 8)}`);
  const home = resolve(root, 'runtime-data/pilot'); await mkdir(home, { recursive: true });
  const directory = resolve(home, runId); await mkdir(directory, { recursive: true });
  const { lstat } = await import('node:fs/promises');
  for (const path of [resolve(root, 'runtime-data'), home, directory]) if ((await lstat(path)).isSymbolicLink()) throw new Error('UNSAFE_RUNTIME_ROOT');
  const config = { count, concurrency, scenario, maxRequests, budgetMicros, mode: 'simulation_only' };
  const configPath = resolve(directory, 'cli-config.json');
  try { await writeFile(configPath, JSON.stringify(config) + '\n', { flag: 'wx' }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; if (JSON.stringify(JSON.parse(await readFile(configPath, 'utf8'))) !== JSON.stringify(config)) throw new Error('CONFIG_CHANGED_USE_NEW_RUN'); }
  try { ({ ledger } = await openPilot(runId)); }
  catch (error) { if (error.message !== 'RUN_NOT_FOUND') throw error; ledger = new PilotLedger(resolve(directory, 'ledger.sqlite')); }
  ledger.register(plannedTasks ?? await buildPilotTasks({ count }));
  const runner = new PilotRunner({ ledger, provider, runDirectory: directory, concurrency, maxRequests, budgetMicros, unitReserveMicros: 1 });
  const onStop = () => runner.pause(); process.once('SIGINT', onStop); process.once('SIGTERM', onStop);
  const started = performance.now();
  const result = await runner.runAll();
  process.removeListener('SIGINT', onStop); process.removeListener('SIGTERM', onStop);
  const sheet = await writeContactSheet({ ledger, directory });
  const report = await writeReport({ ledger, directory, runId, count });
  console.log(JSON.stringify({ run_id: runId, directory, elapsed_ms: Math.round(performance.now() - started), result, report: report.path, contact_sheet: sheet, stats: ledger.stats(), mode: 'simulation_only', api_call_permitted: false, training_eligible: false, note: 'Existing geometric test fixtures only, not model-generated images. Budget units are simulated, not currency.' }, null, 2));
  }
} catch (error) {
  console.error(JSON.stringify({ error: /^[A-Z_]+$/.test(error.message) ? error.message : 'PILOT_RUN_FAILED', api_call_permitted: false })); process.exitCode = 1;
} finally { ledger?.close(); }
