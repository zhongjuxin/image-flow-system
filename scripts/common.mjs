import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const loadJson = async (path) => JSON.parse(await readFile(resolve(root, path), 'utf8'));
export async function loadTasks(path = 'examples/tasks.jsonl') {
  const content = await readFile(resolve(root, path), 'utf8');
  if (Buffer.byteLength(content) > 1048576) throw new Error('JSONL 超过 1 MiB 离线上限');
  return content.split(/\r?\n/).filter((line) => line.trim()).map((line, index) => {
    try { return JSON.parse(line); }
    catch { throw new Error(`JSONL 第 ${index + 1} 个非空行格式错误`); }
  });
}
export async function loadConfig() {
  return Promise.all([loadJson('schemas/task.schema.json'), loadJson('presets/image-edit-default.json'), loadJson('config/offline-limits.json')]);
}
