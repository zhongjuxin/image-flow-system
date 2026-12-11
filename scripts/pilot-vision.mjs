import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { root } from './common.mjs';
import { evaluateVisionGate } from '../lib/pilot/vision/gate.mjs';
import { indexDataset, selectCalibration, readIndexedImage } from '../lib/pilot/vision/dataset.mjs';
import { assertSingleVisionCall, assertVisionScope, VisionCallLedger, limitVisionClient } from '../lib/pilot/vision/session.mjs';
import { SecureHttpsTransport } from '../lib/pilot/providers/secure-transport.mjs';
import { createVisionClient } from '../lib/pilot/vision/client.mjs';
import { VisionCache } from '../lib/pilot/vision/cache.mjs';
import { planSource } from '../lib/pilot/vision/planner.mjs';
import { reviewPair } from '../lib/pilot/vision/reviewer.mjs';

function args(argv) {
  const value = {}; const flags = new Set(['--status', '--index', '--plan', '--review', '--confirm-vision-call', '--pair-confirmed']);
  const fields = new Set(['--snapshot', '--source-id', '--reference-id', '--instruction-file']);
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]; if (Object.hasOwn(value, key)) throw new Error('INVALID_ARGUMENT');
    if (flags.has(key)) value[key] = true;
    else if (fields.has(key) && argv[i + 1] && !argv[i + 1].startsWith('--')) value[key] = argv[++i];
    else throw new Error('INVALID_ARGUMENT');
  }
  if (['--status', '--index', '--plan', '--review'].filter((key) => value[key]).length > 1) throw new Error('INVALID_ARGUMENT');
  return value;
}
function localInput(path) {
  if (typeof path !== 'string') throw new Error('LOCAL_INPUT_REQUIRED');
  const target = resolve(root, path); const rel = relative(resolve(root, 'runtime-data/vision'), target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('VISION_LOCAL_INPUT_ONLY');
  return target;
}
async function saveNew(directory, name, value) { await writeFile(resolve(directory, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' }); }

try {
  const options = args(process.argv.slice(2));
  const config = JSON.parse(await readFile(resolve(root, 'config/pilot-vision.json'), 'utf8'));
  const gate = evaluateVisionGate({ config, env: process.env });
  const status = { vision_enabled: gate.ok, reason: gate.code, model: config.model, mode: 'shadow_only', auto_approve: false, human_final_decision: true, api_calls_permitted: false, batch_permitted: false };
  if (options['--index']) {
    const rules = JSON.parse(await readFile(resolve(root, 'config/data-one-rules.json'), 'utf8'));
    const snapshot = await indexDataset({ sourceRoot: rules.source_root, referenceRoot: rules.reference_root });
    const selection = selectCalibration(snapshot);
    const output = resolve(root, 'runtime-data/vision', `dataset-${snapshot.dataset_id.slice(0, 16)}-${randomUUID().slice(0, 8)}`); await mkdir(output, { recursive: true });
    await saveNew(output, 'index.json', snapshot); await saveNew(output, 'calibration.json', selection);
    console.log(JSON.stringify({ ...status, output, dataset_id: snapshot.dataset_id, summary: snapshot.summary, categories: snapshot.categories, suggested_samples: selection.items.length }, null, 2));
  } else if (options['--plan'] || options['--review']) {
    const rules = JSON.parse(await readFile(resolve(root, 'config/data-one-rules.json'), 'utf8'));
    assertSingleVisionCall({ config, rules, env: process.env, confirm: options['--confirm-vision-call'] === true });
    const index = JSON.parse(await readFile(localInput(options['--snapshot']), 'utf8'));
    if (index.source_root !== resolve(rules.source_root) || index.reference_root !== resolve(rules.reference_root)) throw new Error('DATASET_ROOT_CONFLICT');
    const source = index.sources.find((row) => row.id === options['--source-id']); if (!source) throw new Error('SOURCE_NOT_FOUND');
    assertVisionScope({ config, operation: options['--plan'] ? 'plan' : 'review', datasetId: index.dataset_id, source, rulesVersion: rules.version });
    const categoryRule = rules.categories.find((row) => row.category === source.category); if (!categoryRule) throw new Error('CATEGORY_RULE_REQUIRED');
    const rule = { ...categoryRule, ...rules.common, approved: rules.approved, version: rules.version };
    const sourceBytes = await readIndexedImage({ ...source, root: rules.source_root });
    let reference; let instruction; let resultBytes;
    if (options['--review']) {
      if (!options['--pair-confirmed']) throw new Error('PAIR_CONFIRMATION_REQUIRED');
      reference = index.references.find((row) => row.id === options['--reference-id']);
      if (!reference || reference.source_id !== source.id || reference.pair_status !== 'filename_candidate') throw new Error('PAIR_CONFLICT');
      if (!options['--instruction-file']) throw new Error('INSTRUCTION_MISSING');
      instruction = (await readFile(localInput(options['--instruction-file']), 'utf8')).trim(); if (!instruction || instruction.length > 4000) throw new Error('INVALID_INSTRUCTION');
      resultBytes = await readIndexedImage({ ...reference, root: rules.reference_root });
    }
    const home = resolve(root, 'runtime-data/vision'); await mkdir(home, { recursive: true });
    const output = resolve(home, `sample-${randomUUID()}`); await mkdir(output);
    const ledger = new VisionCallLedger(resolve(home, 'requests.sqlite')); const cache = new VisionCache(resolve(home, 'plans.sqlite'));
    try {
      const client = limitVisionClient({ ledger, config, kind: options['--plan'] ? 'plan' : 'review', client: createVisionClient({ baseUrl: config.baseUrl, model: config.model, apiKey: process.env.VISION_API_KEY, controlHome: resolve(root, 'runtime-data/pilot-real'), transport: new SecureHttpsTransport({ allowedHosts: config.allowedHosts, timeoutMs: 120000 }) }) });
      const result = options['--plan'] ? await planSource({ client, cache, model: config.model, providerId: config.baseUrl, promptVersion: 'industrial-v2', scenario: categoryRule.id, sourceSha256: source.sha256, sourceBytes, rule }) : await reviewPair({ client, model: config.model, promptVersion: 'industrial-v2', sourceBytes, resultBytes, instruction, rule });
      const evidence = { dataset_id: index.dataset_id, source_id: source.id, source_sha256: source.sha256, reference_id: reference?.id ?? null, reference_sha256: reference?.sha256 ?? null, model: config.model, rule_version: rules.version, result, calls: ledger.stats(), human_final_decision: true, approved: false, batch_permitted: false, training_eligible: false };
      await saveNew(output, 'result.json', evidence); console.log(JSON.stringify({ output, ...evidence }, null, 2));
    } finally { cache.close(); ledger.close(); }
  } else console.log(JSON.stringify(status, null, 2));
} catch (error) {
  const code = /^[A-Z_]+$/.test(error.message) ? error.message : 'VISION_FAILED';
  console.error(JSON.stringify({ error: code, api_calls_permitted: false, auto_approve: false, batch_permitted: false })); process.exitCode = 2;
}
