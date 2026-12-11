import { mkdir, lstat, readFile, open, link, rename } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { inspectPng } from '../files.mjs';
import { imageLimits } from './tasks.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function safeDirectory(path) { await mkdir(path, { recursive: true }); if (!(await lstat(path)).isDirectory() || (await lstat(path)).isSymbolicLink()) throw new Error('UNSAFE_OUTPUT_DIRECTORY'); }
async function matches(path, digest) {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile() || info.size > imageLimits.max_input_bytes) throw new Error('OUTPUT_CONFLICT');
    return sha(await readFile(path)) === digest;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function publishImage({ directory, attemptId, bytes, assertLease }) {
  if (!/^[A-Za-z0-9_-]+$/.test(attemptId)) throw new Error('INVALID_ATTEMPT_ID');
  const metadata = inspectPng(bytes, imageLimits);
  const output = resolve(directory, 'outputs'); await safeDirectory(output);
  const stageDir = resolve(output, '.staging'); await safeDirectory(stageDir);
  const stage = resolve(stageDir, `${attemptId}.part`); const target = resolve(output, `${attemptId}.png`);
  assertLease();
  const finalMatches = await matches(target, metadata.sha256);
  if (finalMatches === false) throw new Error('OUTPUT_CONFLICT');
  if (finalMatches === true) return { ...metadata, path: `outputs/${attemptId}.png` };
  const stageMatches = await matches(stage, metadata.sha256);
  if (stageMatches === false) {
    const quarantine = resolve(output, '.quarantine'); await safeDirectory(quarantine); assertLease();
    await rename(stage, resolve(quarantine, `${attemptId}-${randomUUID()}.part`));
  }
  if (stageMatches !== true) {
    const handle = await open(stage, 'wx');
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  } else {
    const handle = await open(stage, 'r'); try { await handle.sync(); } finally { await handle.close(); }
  }
  assertLease();
  try {
    // 同卷硬链接原子创建且不覆盖目标；rename 在部分平台会覆盖已有文件。
    await link(stage, target);
  } catch (error) {
    if (error.code === 'EEXIST') { if (!(await matches(target, metadata.sha256))) throw new Error('OUTPUT_CONFLICT'); }
    else if (['EXDEV', 'ENOTSUP', 'EPERM', 'EOPNOTSUPP'].includes(error.code)) throw new Error('ATOMIC_PUBLICATION_UNSUPPORTED');
    else throw error;
  }
  assertLease();
  // 保留暂存硬链接供中断恢复及经确认的收尾清理，不删除未知文件。
  return { ...metadata, path: `outputs/${attemptId}.png` };
}
