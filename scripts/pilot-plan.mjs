import { resolve } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { root } from './common.mjs';
import { planFolder } from '../lib/pilot/planning.mjs';

try {
  const options = {};
  const allowed = ['input-root', 'variants', 'max-tasks', 'scenario'];
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 2) { const key = args[i].slice(2); if (!args[i].startsWith('--') || !allowed.includes(key) || !args[i + 1]) throw new Error('INVALID_ARGUMENT'); options[key] = args[i + 1]; }
  const result = await planFolder({ inputRoot: resolve(root, options['input-root'] ?? 'examples/images'), variantsPerSource: Number(options.variants ?? 3), maxTasks: Number(options['max-tasks'] ?? 300), scenarioId: options.scenario ?? 'background-change-v1' });
  const directory = resolve(root, 'runtime-data/pilot-plans'); await mkdir(directory, { recursive: true });
  const file = resolve(directory, `plan-${randomUUID()}.json`); await writeFile(file, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ plan_file: file, task_count: result.tasks.length, sources: result.sources, planning_mode: result.planning_mode, api_call_permitted: false, training_eligible: false }, null, 2));
} catch (error) { console.error(JSON.stringify({ error: /^[A-Z_]+$/.test(error.message) ? error.message : 'PLAN_FAILED', api_call_permitted: false })); process.exitCode = 1; }
