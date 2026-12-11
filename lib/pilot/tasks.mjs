import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { resolve, extname, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { root } from '../../scripts/common.mjs';
import { inspectPng } from '../files.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
export const imageLimits = { max_input_bytes: 10 * 1024 * 1024, max_pixels: 25_000_000 };

export async function buildPilotTasks({ count, sourceRoot = resolve(root, 'examples/images'), scenarioId = 'background-change-v1' }) {
  if (!Number.isSafeInteger(count) || count < 1 || count > 100000) throw new Error('INVALID_PILOT_COUNT');
  const directory = await realpath(sourceRoot);
  const files = (await readdir(directory)).filter((name) => extname(name).toLowerCase() === '.png').sort();
  if (!files.length) throw new Error('NO_PILOT_SOURCES');
  const sources = [];
  for (const name of files) {
    const path = await realpath(resolve(directory, name));
    const rel = relative(directory, path);
    if (isAbsolute(rel) || rel.startsWith('..')) throw new Error('SOURCE_PATH_ESCAPE');
    const info = await stat(path);
    if (!info.isFile() || info.size > imageLimits.max_input_bytes) throw new Error('SOURCE_TOO_LARGE');
    const meta = inspectPng(await readFile(path), imageLimits);
    sources.push({ path: relative(root, path).split('\\').join('/'), sha256: meta.sha256, source_id: `source-${meta.sha256.slice(0, 24)}` });
  }
  return Array.from({ length: count }, (_, index) => {
    const source = sources[index % sources.length];
    return {
      task_id: `pilot-task-${String(index + 1).padStart(6, '0')}`,
      source_id: source.source_id, source_group_id: source.source_id,
      split: Number.parseInt(source.sha256.slice(0, 8), 16) % 20 === 0 ? 'validation' : 'train',
      source_path: source.path, source_sha256: source.sha256,
      scenario_id: scenarioId, variant_index: index,
      instruction: '将背景改为纯灰色，保持主体的形状、颜色和位置不变。',
      preserve_attributes: ['subject_shape', 'subject_color', 'subject_position'],
      rights: { external_upload_authorized: false, training_use_authorized: false },
      simulation_fixture: true,
    };
  });
}

export function validateTask(task) {
  const allowed = ['task_id', 'source_id', 'source_group_id', 'split', 'source_path', 'source_sha256', 'scenario_id', 'variant_index', 'instruction', 'preserve_attributes', 'rights', 'simulation_fixture'];
  if (!task || Object.keys(task).some((key) => !allowed.includes(key))) throw new Error('INVALID_TASK_FIELDS');
  for (const key of ['task_id', 'source_id', 'source_group_id', 'scenario_id']) {
    if (typeof task[key] !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(task[key])) throw new Error('INVALID_TASK_ID');
  }
  if (!['train', 'validation', 'test', 'calibration', 'unassigned'].includes(task.split)) throw new Error('INVALID_SPLIT');
  if (typeof task.instruction !== 'string' || !task.instruction.trim() || task.instruction.length > 4000) throw new Error('INVALID_INSTRUCTION');
  if (!/^[a-f0-9]{64}$/.test(task.source_sha256) || typeof task.source_path !== 'string' || !task.source_path) throw new Error('INVALID_SOURCE');
  const sourceRel = relative(root, resolve(root, task.source_path));
  if (!sourceRel || sourceRel.startsWith('..') || isAbsolute(sourceRel)) throw new Error('INVALID_SOURCE');
  if (!Array.isArray(task.preserve_attributes) || task.preserve_attributes.some((x) => typeof x !== 'string' || x.length > 200)) throw new Error('INVALID_PRESERVATION');
  if (!task.rights || typeof task.rights.external_upload_authorized !== 'boolean' || typeof task.rights.training_use_authorized !== 'boolean') throw new Error('INVALID_RIGHTS');
  return task;
}
