import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root } from './common.mjs';
import { PilotLedger } from '../lib/pilot/ledger.mjs';
import { adoptAndVerify } from '../lib/pilot/adopt-probe.mjs';

// 把一次已成功的真实探测纳入台账，走审核与导出，产出可核查的验收结果。
function argValue(argv, name) { const index = argv.indexOf(name); return index >= 0 ? argv[index + 1] : null; }
function safeRunId(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value)) throw new Error('INVALID_RUN_ID'); return value; }
async function latestSuccessfulProbe(home) {
  const entries = await readdir(home, { withFileTypes: true }); const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('probe-')) continue;
    const directory = resolve(home, entry.name);
    try { const result = JSON.parse(await readFile(resolve(directory, 'result.json'), 'utf8')); if (result.ok === true && result.state === 'stored') candidates.push({ name: entry.name, at: (await stat(directory)).mtimeMs }); } catch {}
  }
  candidates.sort((a, b) => b.at - a.at);
  return candidates[0]?.name ?? null;
}

try {
  const argv = process.argv.slice(2);
  const home = resolve(root, 'runtime-data/pilot-real');
  const explicit = argValue(argv, '--probe');
  const probeName = explicit ?? await latestSuccessfulProbe(home);
  if (!probeName || !/^probe-[A-Za-z0-9._-]{1,120}$/.test(probeName)) throw new Error('PROBE_NOT_FOUND');
  const probeDirectory = resolve(home, probeName);
  const result = JSON.parse(await readFile(resolve(probeDirectory, 'result.json'), 'utf8'));
  if (result.ok !== true) throw new Error('PROBE_NOT_SUCCESSFUL');
  const runId = safeRunId(argValue(argv, '--run-id') ?? `real-${probeName.replace(/^probe-/, '').replace(/[^A-Za-z0-9]+/g, '-').slice(0, 48)}`);
  const runs = resolve(root, 'runtime-data/pilot'); await mkdir(runs, { recursive: true });
  const directory = resolve(runs, runId); await mkdir(directory, { recursive: true });
  const ledger = new PilotLedger(resolve(directory, 'ledger.sqlite'));
  try {
    const adopted = await adoptAndVerify({ directory, ledger, probeDirectory, approve: argv.includes('--approve-and-export') });
    console.log(JSON.stringify({ run_id: runId, ...adopted, probe: probeName, mode: 'production', training_eligible: false, api_call_permitted: true, note: 'Real model output adopted once; no additional generation was requested. Training use remains unauthorized.' }, null, 2));
  } finally { ledger.close(); }
} catch (error) {
  const allowed = ['PROBE_NOT_FOUND', 'PROBE_NOT_SUCCESSFUL', 'PROBE_HASH_MISMATCH', 'PROBE_NOT_RESERVED', 'INVALID_RUN_ID', 'SOURCE_PATH_NOT_ALLOWED', 'MODE_LOCKED', 'NO_APPROVED_ARTIFACTS'];
  console.error(JSON.stringify({ error: allowed.includes(error.message) ? error.message : 'ADOPT_FAILED', detail: allowed.includes(error.message) ? undefined : error.message })); process.exitCode = 1;
}
