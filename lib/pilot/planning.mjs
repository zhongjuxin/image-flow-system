import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { relative, isAbsolute, resolve } from 'node:path';
import { root } from '../../scripts/common.mjs';
import { inspectPng } from '../files.mjs';
import { imageLimits } from './tasks.mjs';

const templates = {
  'background-change-v1': ['将背景改为纯灰色，保持主体的形状、颜色和位置不变。', '将背景改为柔和的室内工作室环境，保持主体的形状、颜色和文字不变。', '将背景改为自然环境，保持主体的形状、颜色、文字和位置不变。'],
};
function inside(base, path) { const rel = relative(base, path); return path === base || (!rel.startsWith('..') && !isAbsolute(rel)); }
export async function planFolder({ inputRoot = resolve(root, 'examples/images'), variantsPerSource = 3, maxTasks = 300, scenarioId }) {
  const bases = [resolve(root, 'examples/images'), resolve(root, 'runtime-data/pilot-inputs')];
  const selected = bases.find((base) => inside(base, resolve(inputRoot)));
  if (!selected) throw new Error('INPUT_ROOT_NOT_ALLOWED');
  if (!Number.isSafeInteger(variantsPerSource) || variantsPerSource < 1 || variantsPerSource > 3) throw new Error('INVALID_VARIANT_COUNT');
  if (!Number.isSafeInteger(maxTasks) || maxTasks < 1 || maxTasks > 1000) throw new Error('INVALID_TASK_LIMIT');
  if (!Object.hasOwn(templates, scenarioId)) throw new Error('UNKNOWN_SCENARIO');
  const base = await realpath(inputRoot); if (!inside(selected, base)) throw new Error('INPUT_SYMLINK_ESCAPE');
  const files = (await readdir(base)).filter((name) => name.toLowerCase().endsWith('.png')).sort();
  const tasks = []; const sources = new Set();
  for (const name of files) {
    if (tasks.length >= maxTasks) break;
    const path = await realpath(resolve(base, name)); if (!inside(base, path)) throw new Error('INPUT_SYMLINK_ESCAPE');
    const info = await stat(path); if (!info.isFile()) continue; if (info.size > imageLimits.max_input_bytes) throw new Error('SOURCE_TOO_LARGE');
    const meta = inspectPng(await readFile(path), imageLimits); if (sources.has(meta.sha256)) continue;
    sources.add(meta.sha256); const sourceId = `source-${meta.sha256.slice(0, 24)}`;
    for (let index = 0; index < variantsPerSource && tasks.length < maxTasks; index++) tasks.push({ task_id: `planned-${sourceId}-${String(index).padStart(2, '0')}`, source_id: sourceId, source_group_id: sourceId, split: Number.parseInt(meta.sha256.slice(0, 8), 16) % 20 === 0 ? 'validation' : 'train', source_path: relative(root, path).split('\\').join('/'), source_sha256: meta.sha256, scenario_id: scenarioId, variant_index: index, instruction: templates[scenarioId][index], preserve_attributes: ['subject_shape', 'subject_color', 'subject_position', 'visible_text'], rights: { external_upload_authorized: false, training_use_authorized: false }, simulation_fixture: false });
  }
  if (!tasks.length) throw new Error('NO_PILOT_SOURCES');
  return { sources: sources.size, tasks, planning_mode: 'approved_template_not_ai_analysis', api_call_permitted: false, training_eligible: false, mode: 'simulation_only' };
}
