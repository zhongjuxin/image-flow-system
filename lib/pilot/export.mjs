import { mkdir, readFile, realpath, stat, lstat, open, link, rename } from 'node:fs/promises';
import { resolve, relative, isAbsolute, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { inspectPng } from '../files.mjs';
import { root } from '../../scripts/common.mjs';
import { imageLimits } from './tasks.mjs';

const sha = (buffer) => createHash('sha256').update(buffer).digest('hex');
function csvCell(value) { let text = String(value ?? ''); if (/^[\s]*[=+@-]/.test(text) || /^[\t\r\n]/.test(text)) text = `'${text}`; return `"${text.replaceAll('"', '""')}"`; }
function csv(rows) { const fields = ['artifact_id', 'task_id', 'source_sha256', 'target_sha256', 'instruction', 'review_id', 'mode', 'training_eligible']; return [fields.map(csvCell).join(','), ...rows.map((row) => fields.map((field) => csvCell(row[field])).join(','))].join('\r\n') + '\r\n'; }
async function safeRead(base, path) {
  const directory = await realpath(base); const target = await realpath(resolve(directory, path)); const rel = relative(directory, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('UNSAFE_EXPORT_PATH');
  const info = await stat(target); if (!info.isFile() || info.size > imageLimits.max_input_bytes) throw new Error('INVALID_IMAGE_SIZE');
  return readFile(target);
}
function safeId(id) { if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(id)) throw new Error('INVALID_EXPORT_ID'); }
async function safeDirectory(path) { await mkdir(path, { recursive: true }); const info = await lstat(path); if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('UNSAFE_EXPORT_PATH'); }
async function basePath(directory, exportId) {
  safeId(exportId); const home = resolve(directory, 'exports'); await safeDirectory(home);
  const base = resolve(home, exportId); await safeDirectory(base); return base;
}
async function exists(path) { try { await lstat(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }
async function writeImmutable(base, path, content) {
  const bytes = Buffer.from(content); const target = resolve(base, path); await safeDirectory(dirname(target));
  if (await exists(target)) {
    const info = await lstat(target);
    if (info.isSymbolicLink() || !info.isFile() || sha(await safeRead(base, path)) !== sha(bytes)) throw new Error('EXPORT_FILE_CONFLICT');
    return;
  }
  const stages = resolve(base, '.staging'); await safeDirectory(stages);
  const stage = resolve(stages, `${sha(path)}-${sha(bytes)}.part`);
  if (await exists(stage)) {
    const info = await lstat(stage);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error('UNSAFE_EXPORT_PATH');
    if (sha(await safeRead(base, relative(base, stage))) !== sha(bytes)) {
      const quarantine = resolve(base, '.quarantine'); await safeDirectory(quarantine);
      await rename(stage, resolve(quarantine, `${randomUUID()}.part`));
    }
  }
  if (!(await exists(stage))) {
    const handle = await open(stage, 'wx'); try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  }
  try { await link(stage, target); }
  catch (error) { if (error.code !== 'EEXIST') throw error; if (sha(await safeRead(base, path)) !== sha(bytes)) throw new Error('EXPORT_FILE_CONFLICT'); }
}

export async function exportPilot({ directory, ledger, exportId = `pilot-export-${randomUUID()}`, shardSize = 1000, checkpoint }) {
  safeId(exportId);
  if (!Number.isSafeInteger(shardSize) || shardSize < 1 || shardSize > 1000) throw new Error('INVALID_SHARD_SIZE');
  if (ledger.stats().trainingEligible !== false) throw new Error('MODE_NOT_SIMULATION');
  if (!ledger.stats().approved) throw new Error('NO_APPROVED_ARTIFACTS');
  const home = resolve(directory, 'exports'); await safeDirectory(home);
  try { await mkdir(resolve(home, exportId)); } catch (error) { if (error.code === 'EEXIST') throw new Error('EXPORT_EXISTS'); throw error; }
  ledger.freezeExport(exportId, { shardSize, created_at: new Date().toISOString() });
  return recoverPilotExport({ directory, ledger, exportId, checkpoint });
}

export async function recoverPilotExport({ directory, ledger, exportId, checkpoint = () => {} }) {
  const frozen = ledger.assertExportCurrent(exportId);
  if (frozen.state === 'completed') { await verifyExportForUse({ directory, ledger, exportId }); return result(resolve(directory, 'exports', exportId), frozen); }
  if (!Number.isSafeInteger(frozen.shardSize) || frozen.shardSize < 1 || frozen.shardSize > 1000 || !frozen.created_at) throw new Error('LEGACY_EXPORT_NOT_RECOVERABLE');
  const base = await basePath(directory, exportId);
  if (await exists(resolve(base, 'REVOKED.json'))) throw new Error('EXPORT_REVOKED');
  ledger.advanceExport(exportId, 'exporting');
  const shards = []; let count = 0; let cursor = ''; let buffer = [];
  async function flush() {
    if (!buffer.length) return;
    ledger.assertExportCurrent(exportId);
    const name = `shard-${String(shards.length + 1).padStart(6, '0')}`; await safeDirectory(resolve(base, name)); await safeDirectory(resolve(base, name, 'images'));
    const rows = [];
    for (const entry of buffer) {
      const artifact = ledger.artifact(entry.artifact_id);
      if (artifact.status !== 'approved' || artifact.revision !== entry.revision) throw new Error('EXPORT_REVOKED');
      const task = ledger.task(artifact.task_id); const review = ledger.reviewRecord(entry.review_id);
      const source = await safeRead(root, task.source_path); const target = await safeRead(directory, artifact.path);
      inspectPng(source, imageLimits); inspectPng(target, imageLimits);
      if (sha(source) !== task.source_sha256 || sha(target) !== artifact.sha256) throw new Error('IMAGE_HASH_MISMATCH');
      const sourcePath = `images/${task.source_id}.png`; const targetPath = `images/${artifact.artifact_id}.png`;
      await writeImmutable(base, `${name}/${sourcePath}`, source); await writeImmutable(base, `${name}/${targetPath}`, target);
      const runMode = ledger.mode(); const job = ledger.getAttempt(artifact.attempt_id).job;
      if (job?.provenance?.contract_sha256) {
        const contractBytes = await safeRead(directory, 'single-contract.json');
        if (sha(contractBytes.toString('utf8').trim()) !== job.provenance.contract_sha256) throw new Error('INVALID_LINEAGE');
        await writeImmutable(base, 'single-contract.json', contractBytes);
      }
      rows.push({ schema_version: '1.0', artifact_id: artifact.artifact_id, task_id: task.task_id, attempt_id: artifact.attempt_id, source_group_id: task.source_group_id, split: task.split, source_sha256: task.source_sha256, target_sha256: artifact.sha256, source_path: sourcePath, target_path: targetPath, instruction: artifact.instruction, review_id: review.review_id, artifact_revision: artifact.revision, mode: runMode, model: job?.model ?? null, ...(job?.provenance?.contract_sha256 ? { contract_sha256: job.provenance.contract_sha256, rule_version: job.provenance.rule_version, prompt_version: job.provenance.prompt_version } : {}), training_eligible: false });
    }
    const manifest = rows.map((row) => JSON.stringify(row) + '\n').join(''); const manifestCsv = csv(rows);
    await writeImmutable(base, `${name}/manifest.jsonl`, manifest); await writeImmutable(base, `${name}/manifest.csv`, manifestCsv);
    const shard = { path: name, count: rows.length, manifest_sha256: sha(manifest), csv_sha256: sha(manifestCsv) };
    await writeImmutable(base, `${name}/CHECKPOINT.json`, JSON.stringify(shard) + '\n');
    shards.push(shard); count += rows.length; buffer = [];
    await checkpoint({ phase: 'shard_published', shard: name });
  }
  while (true) {
    const page = ledger.exportPage(exportId, cursor, 100); if (!page.length) break;
    for (const entry of page) { buffer.push(entry); if (buffer.length === frozen.shardSize) await flush(); }
    cursor = page.at(-1).artifact_id;
  }
  await flush();
  if (count !== frozen.count) throw new Error('COUNT_MISMATCH');
  const complete = { mode: ledger.mode(), training_eligible: false, export_id: exportId, count, shards, created_at: frozen.created_at };
  ledger.advanceExport(exportId, 'publishing');
  await verifyContents(base, complete, ledger);
  await checkpoint({ phase: 'before_complete' }); ledger.assertExportCurrent(exportId);
  await writeImmutable(base, 'COMPLETE.json', JSON.stringify(complete, null, 2) + '\n');
  await checkpoint({ phase: 'after_complete' });
  await verifyPilotExport(base); ledger.completeExport(exportId, { ...complete, shardSize: frozen.shardSize });
  await verifyExportForUse({ directory, ledger, exportId });
  return result(base, complete);
}
function result(directory, info) { return { directory, export_id: info.export_id, count: info.count, shards: info.shards.length, mode: info.mode, training_eligible: false }; }

async function verifyContents(directory, complete, ledger = null) {
  if (!['simulation_only', 'production'].includes(complete.mode) || complete.training_eligible !== false || !Array.isArray(complete.shards)) throw new Error('INVALID_EXPORT');
  if (ledger && complete.mode !== ledger.mode()) throw new Error('INVALID_LINEAGE');
  let count = 0; let cursor = ''; const groups = new Map(); const ids = new Set(); const shardIds = new Set();
  for (const shard of complete.shards) {
    if (!/^shard-\d{6}$/.test(shard.path) || shardIds.has(shard.path)) throw new Error('UNSAFE_EXPORT_PATH'); shardIds.add(shard.path);
    const dir = resolve(directory, shard.path); const manifest = (await safeRead(directory, `${shard.path}/manifest.jsonl`)).toString('utf8'); const manifestCsv = (await safeRead(directory, `${shard.path}/manifest.csv`)).toString('utf8');
    if (sha(manifest) !== shard.manifest_sha256 || sha(manifestCsv) !== shard.csv_sha256) throw new Error('INTEGRITY_MISMATCH');
    const rows = manifest.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    if (rows.length !== shard.count || csv(rows) !== manifestCsv) throw new Error('INTEGRITY_MISMATCH');
    for (const row of rows) {
      if (row.mode !== complete.mode || row.training_eligible !== false || !row.review_id || !row.attempt_id || ids.has(row.artifact_id)) throw new Error('INVALID_LINEAGE');
      ids.add(row.artifact_id);
      if (groups.has(row.source_group_id) && groups.get(row.source_group_id) !== row.split) throw new Error('SOURCE_CONFLICT');
      groups.set(row.source_group_id, row.split);
      for (const [path, digest] of [[row.source_path, row.source_sha256], [row.target_path, row.target_sha256]]) {
        if (!/^images\/[A-Za-z0-9_-]+\.png$/.test(path)) throw new Error('UNSAFE_EXPORT_PATH');
        const bytes = await safeRead(dir, path); inspectPng(bytes, imageLimits); if (sha(bytes) !== digest) throw new Error('IMAGE_HASH_MISMATCH');
      }
      if (row.contract_sha256) {
        const text = (await safeRead(directory, 'single-contract.json')).toString('utf8').trim();
        const contract = JSON.parse(text);
        if (sha(text) !== row.contract_sha256 || contract.rule.version !== row.rule_version || contract.task_id !== row.task_id || contract.instruction !== row.instruction || contract.source.sha256 !== row.source_sha256 || contract.collection !== row.split) throw new Error('INVALID_LINEAGE');
      }
      if (ledger) {
        const entry = ledger.exportPage(complete.export_id, cursor, 1)[0]; const artifact = ledger.artifact(row.artifact_id); const task = ledger.task(artifact.task_id);
        const attempt = ledger.getAttempt(artifact.attempt_id);
        if (row.contract_sha256 !== attempt.job?.provenance?.contract_sha256 || row.rule_version !== attempt.job?.provenance?.rule_version || row.prompt_version !== attempt.job?.provenance?.prompt_version) throw new Error('INVALID_LINEAGE');
        if (row.mode !== ledger.mode() || artifact.mode !== row.mode || row.model !== (attempt.job?.model ?? null)) throw new Error('INVALID_LINEAGE');
        if (!entry || entry.artifact_id !== row.artifact_id || entry.revision !== row.artifact_revision || entry.review_id !== row.review_id || artifact.status !== 'approved' || artifact.revision !== row.artifact_revision || artifact.attempt_id !== row.attempt_id || task.task_id !== row.task_id || artifact.instruction !== row.instruction || artifact.sha256 !== row.target_sha256 || task.source_sha256 !== row.source_sha256 || task.source_group_id !== row.source_group_id || task.split !== row.split) throw new Error('INVALID_LINEAGE');
        cursor = row.artifact_id;
      }
    }
    count += rows.length;
  }
  if (count !== complete.count || (ledger && (count !== ledger.exportInfo(complete.export_id).count || ledger.exportPage(complete.export_id, cursor, 1).length))) throw new Error('COUNT_MISMATCH');
  return { count, mode: complete.mode, training_eligible: false };
}
export async function verifyPilotExport(directory) {
  if (await exists(resolve(directory, 'REVOKED.json'))) throw new Error('EXPORT_REVOKED');
  let complete; try { complete = JSON.parse((await safeRead(directory, 'COMPLETE.json')).toString('utf8')); } catch { throw new Error('INCOMPLETE_EXPORT'); }
  return verifyContents(directory, complete);
}
export async function verifyExportForUse({ directory, ledger, exportId }) {
  safeId(exportId); const info = ledger.assertExportCurrent(exportId);
  if (info.state !== 'completed') throw new Error('EXPORT_INCOMPLETE');
  const base = await basePath(directory, exportId); await verifyPilotExport(base);
  const complete = JSON.parse((await safeRead(base, 'COMPLETE.json')).toString('utf8'));
  if (complete.export_id !== exportId || complete.mode !== ledger.mode() || info.mode !== complete.mode || JSON.stringify(info.shards) !== JSON.stringify(complete.shards) || info.created_at !== complete.created_at || info.count !== complete.count) throw new Error('INVALID_LINEAGE');
  const checked = await verifyContents(base, complete, ledger); ledger.assertExportCurrent(exportId); return checked;
}
export async function syncRevokedExports({ directory, ledger }) {
  let cursor = ''; let count = 0;
  while (true) {
    const page = ledger.pageExports({ cursor, limit: 100 });
    for (const info of page) if (info.state === 'revoked') { const base = await basePath(directory, info.export_id); await writeImmutable(base, 'REVOKED.json', JSON.stringify({ export_id: info.export_id, state: 'revoked', mode: 'simulation_only', training_eligible: false }) + '\n'); count++; }
    if (page.length < 100) break; cursor = page.at(-1).export_id;
  }
  return { count };
}
