import { open, readFile, lstat, link, rename } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export async function writeImmutableFile(path, content, { conflict = 'IMMUTABLE_FILE_CONFLICT', assertLease = () => {} } = {}) {
  const bytes = Buffer.from(content); const digest = sha(bytes);
  async function matches(target) {
    try { const info = await lstat(target); if (!info.isFile() || info.isSymbolicLink() || info.size > 15 * 1024 * 1024) throw new Error(conflict); return sha(await readFile(target)) === digest; }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  assertLease(); const current = await matches(path);
  if (current === true) return;
  if (current === false) throw new Error(conflict);
  const stage = `${path}.${digest}.part`;
  if (await matches(stage) === false) { assertLease(); await rename(stage, `${stage}.${randomUUID()}.quarantine`); }
  try { const file = await open(stage, 'wx'); try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); } }
  catch (error) { if (error.code !== 'EEXIST') throw error; if (!(await matches(stage))) throw new Error(conflict); }
  assertLease();
  try { await link(stage, path); } catch (error) { if (error.code !== 'EEXIST') throw error; if (!(await matches(path))) throw new Error(conflict); }
  assertLease();
}
