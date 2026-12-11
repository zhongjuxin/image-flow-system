import { DatabaseSync } from 'node:sqlite';
import { mkdir, readFile, lstat, realpath, writeFile, readdir } from 'node:fs/promises';
import { resolve, relative, isAbsolute, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { root } from '../../scripts/common.mjs';
import { writeImmutableFile } from './immutable-file.mjs';
import { configuredLocation } from './materials.mjs';
import { batchId as checkBatchId } from './batches.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');
const pad = (index) => String(index + 1).padStart(2, '0');
const safeName = (value, code) => { if (typeof value !== 'string' || !value || value.length > 120 || /[\\/:*?"<>|]/.test(value) || value === '.' || value === '..') throw Error(code); return value; };
async function ensureDir(path) { await mkdir(path, { recursive: true }); const info = await lstat(path); if (!info.isDirectory() || info.isSymbolicLink()) throw Error('UNSAFE_ARCHIVE_DIRECTORY'); }
function inside(base, path) { const rel = relative(base, path); return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel); }
async function readSafe(base, path, max = 16 * 1024 * 1024) {
  const actualBase = await realpath(base); const actual = await realpath(resolve(base, path));
  if (!inside(actualBase, actual)) throw Error('UNSAFE_ARCHIVE_PATH');
  const info = await lstat(actual); if (!info.isFile() || info.isSymbolicLink() || info.size > max) throw Error('ARCHIVE_FILE_INVALID');
  return readFile(actual);
}
const cell = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;
const CSV_HEADERS = ['批次ID', '原图组ID', '变体ID', '缺陷类别', '变体序号', '实际完整提示词', '原图最初绝对路径', '归档原图相对路径', '归档结果相对路径', '模型', '生成时间', '原图哈希', '结果哈希', 'AI结论', 'AI理由', 'AI说明', '人工决定', '人工理由', '人工审核人', '任务ID', '候选ID', '尝试ID', '操作ID', '审核版本', '生成状态', '错误代码', '先前使用阶段'];
function csvValue(row, header) {
  return ({
    批次ID: row.batch_id, 原图组ID: row.original_group_id, 变体ID: row.variant_id, 缺陷类别: row.category, 变体序号: row.variant_index + 1,
    实际完整提示词: row.instruction, 原图最初绝对路径: row.original_path, 归档原图相对路径: row.archive_source_path, 归档结果相对路径: row.archive_result_path,
    模型: row.model, 生成时间: row.generated_at, 原图哈希: row.source_sha256, 结果哈希: row.result_sha256,
    AI结论: row.ai_verdict, AI理由: row.ai_reason, AI说明: row.ai_notes, 人工决定: row.human_decision, 人工理由: row.human_reason, 人工审核人: row.human_actor,
    任务ID: row.task_id, 候选ID: row.artifact_id, 尝试ID: row.attempt_id, 操作ID: row.operation_id, 审核版本: row.review_revision, 生成状态: row.generation_state, 错误代码: row.error_code, 先前使用阶段: (row.prior_phases ?? []).join('/')
  })[header];
}
const toCsv = (rows) => Buffer.from('\uFEFF' + [CSV_HEADERS.join(','), ...rows.map((row) => CSV_HEADERS.map((header) => cell(csvValue(row, header))).join(','))].join('\r\n') + '\r\n');
const toJsonl = (rows) => Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
const writeText = (path, bytes) => writeFile(path, bytes);
async function registry(db, table, key) { return db.prepare(`SELECT * FROM ${table} WHERE ${table === 'archives' ? 'batch_id' : 'version_id'}=?`).get(key); }

export class ArchiveStore {
  constructor({ home = resolve(root, 'runtime-data/archive-registry'), location = configuredLocation } = {}) { this.home = home; this.location = location; }
  async db() {
    await ensureDir(this.home); const path = resolve(this.home, 'archive.sqlite');
    try { if ((await lstat(path)).isSymbolicLink()) throw Error('UNSAFE_ARCHIVE_DATABASE'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const db = new DatabaseSync(path); db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS archives(batch_id TEXT PRIMARY KEY,location_id TEXT NOT NULL,directory TEXT NOT NULL,fingerprint TEXT NOT NULL,data TEXT NOT NULL,state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deliveries(version_id TEXT PRIMARY KEY,batch_id TEXT NOT NULL,location_id TEXT NOT NULL,directory TEXT NOT NULL,fingerprint TEXT NOT NULL,data TEXT NOT NULL,state TEXT NOT NULL);`); return db;
  }
  async rootFor(locationId) {
    const location = await this.location('archives', locationId); let base;
    try { const info = await lstat(location.path); if (!info.isDirectory() || info.isSymbolicLink()) throw Error('ARCHIVE_ROOT_UNAVAILABLE'); base = await realpath(location.path); }
    catch (error) { if (error.code === 'ENOENT') throw Error('ARCHIVE_ROOT_UNAVAILABLE'); throw error; }
    return { location, base };
  }
  async batchDirectory(locationId, id) {
    checkBatchId(id); const { base } = await this.rootFor(locationId);
    const p6 = resolve(base, 'P6'); await ensureDir(p6);
    const batchRoot = resolve(p6, id); await ensureDir(batchRoot);
    const actual = await realpath(batchRoot); if (!inside(base, actual)) throw Error('UNSAFE_ARCHIVE_DIRECTORY');
    return { batchRoot: actual, base };
  }
  rowFor({ id, entry, variant, artifact, task, attempt, human, review }) {
    const generated = Boolean(artifact && attempt);
    return {
      batch_id: id, original_group_id: entry.source.source_group_id, variant_id: variant.runId, category: entry.source.category, variant_index: variant.index,
      instruction: artifact?.instruction ?? null, original_path: entry.source.path,
      archive_source_path: `全部候选/${entry.source.category}/${entry.source.source_group_id}/原图.png`,
      archive_result_path: generated ? `全部候选/${entry.source.category}/${entry.source.source_group_id}/变体${pad(variant.index)}.png` : null,
      model: attempt?.job?.model ?? null, generated_at: attempt?.created_at ? new Date(attempt.created_at).toISOString() : null,
      source_sha256: entry.source.sha256, result_sha256: artifact?.sha256 ?? null,
      ai_verdict: review?.result?.verdict ?? null, ai_reason: review?.result?.reason_code ?? null, ai_notes: review?.result?.notes ?? null,
      human_decision: human?.decision ?? null, human_reason: human?.reason ?? null, human_actor: human?.actor ?? null,
      task_id: artifact?.task_id ?? null, artifact_id: artifact?.artifact_id ?? null, attempt_id: artifact?.attempt_id ?? null, operation_id: variant.operationId,
      review_revision: human?.revision ?? artifact?.revision ?? null, generation_state: generated ? 'stored' : 'not_generated', error_code: null, status: artifact?.status ?? 'not_generated', prior_phases: entry.source.prior_phases ?? []
    };
  }
  async collect({ id, manifest, service }) {
    const rows = [];
    for (const entry of manifest.entries) for (const variant of entry.variants) {
      let state = null;
      try { state = await service.singleStatus(variant.runId); } catch (error) { if (!['RUN_NOT_FOUND', 'SINGLE_NOT_FOUND'].includes(error.message)) throw error; }
      const generation = state?.stages?.generate; const review = state?.stages?.review;
      if (generation?.state === 'stored' && review?.state !== 'reviewed') throw Error('ARCHIVE_AI_REVIEW_INCOMPLETE');
      if (!['stored', 'blocked', 'failed', 'needs_human'].includes(generation?.state ?? 'missing')) throw Error('ARCHIVE_EXECUTION_NOT_FINAL');
      if (generation?.state !== 'stored') {
        const row = this.rowFor({ id, entry, variant, artifact: null, task: null, attempt: null, human: null, review: null });
        row.generation_state = generation?.state ?? 'missing'; row.error_code = generation?.result?.code ?? null; rows.push(row); continue;
      }
      const page = await service.artifacts(variant.runId, { limit: 1 }); const artifact = page.items[0];
      if (!artifact) throw Error('ARCHIVE_ARTIFACT_MISSING');
      const { openPilot } = await import('./service.mjs'); const run = await openPilot(variant.runId); let task; let attempt; let human;
      try { task = run.ledger.task(artifact.task_id); attempt = run.ledger.getAttempt(artifact.attempt_id); human = run.ledger.latestReview(artifact.artifact_id); }
      finally { run.ledger.close(); }
      rows.push(this.rowFor({ id, entry, variant, artifact, task, attempt, human, review }));
    }
    return rows;
  }
  async archive({ batchId: id, manifest, service, locationId, confirmDestination }) {
    checkBatchId(id); if (confirmDestination !== true) throw Error('ARCHIVE_CONFIRMATION_REQUIRED');
    if (manifest.acceptance?.archiveLocationId !== locationId) throw Error('ARCHIVE_LOCATION_CONFIRMATION_REQUIRED');
    const { reportBatch } = await import('./batch-report.mjs'); const report = await reportBatch(service, manifest);
    if (report.unknown || report.reviewUnknown) throw Error('ARCHIVE_UNKNOWN_BLOCKED');
    if (report.human.pending) throw Error('ARCHIVE_HUMAN_REVIEW_INCOMPLETE');
    if (report.generated !== report.total || report.failed) throw Error('ARCHIVE_INCOMPLETE_COVERAGE');
    const { batchRoot } = await this.batchDirectory(locationId, id);
    const rows = await this.collect({ id, manifest, service });
    for (const entry of manifest.entries) {
      safeName(entry.source.category, 'ARCHIVE_CATEGORY_INVALID'); safeName(entry.source.source_group_id, 'ARCHIVE_GROUP_INVALID');
      const sourceBytes = await readSafe(root, resolve('runtime-data/batch-inputs', entry.source.sha256 + '.png'));
      if (sha(sourceBytes) !== entry.source.sha256) throw Error('ARCHIVE_SOURCE_HASH_MISMATCH');
      const groupDir = resolve(batchRoot, '全部候选', entry.source.category, entry.source.source_group_id); await ensureDir(groupDir);
      await writeImmutableFile(resolve(groupDir, '原图.png'), sourceBytes);
    }
    for (const row of rows.filter((item) => item.archive_result_path)) {
      const { openPilot } = await import('./service.mjs'); const run = await openPilot(row.variant_id);
      let bytes; try { const artifact = run.ledger.artifact(row.artifact_id); bytes = await readSafe(run.directory, artifact.path); } finally { run.ledger.close(); }
      if (sha(bytes) !== row.result_sha256) throw Error('ARCHIVE_RESULT_HASH_MISMATCH');
      await ensureDir(dirname(resolve(batchRoot, row.archive_result_path)));
      await writeImmutableFile(resolve(batchRoot, row.archive_result_path), bytes);
    }
    const manifestJsonl = toJsonl(rows); const candidatesCsv = toCsv(rows); const { rows: _ignored, ...reportRest } = report;
    const fingerprint = sha(JSON.stringify({ manifest: sha(manifestJsonl), rows: rows.map((row) => [row.variant_id, row.status, row.result_sha256, row.human_decision, row.review_revision]) }));
    const complete = { batchId: id, fingerprint, count: rows.length, generated: rows.filter((row) => row.generation_state === 'stored').length, failed: rows.filter((row) => row.generation_state !== 'stored').length, human: report.human, manifestSha256: sha(manifestJsonl), csvSha256: sha(candidatesCsv), createdAt: new Date().toISOString(), training_eligible: false };
    try {
      const prior = JSON.parse(await readFile(resolve(batchRoot, 'COMPLETE.json'), 'utf8'));
      if (prior.fingerprint === fingerprint) { const db = await this.db(); try { db.prepare('INSERT OR REPLACE INTO archives VALUES(?,?,?,?,?,?)').run(id, locationId, batchRoot, fingerprint, JSON.stringify({ rows: rows.map((row) => ({ runId: row.variant_id, revision: row.review_revision, resultSha256: row.result_sha256 })) }), 'completed'); } finally { db.close(); } await this.verifyArchive(id); return { ...prior, directory: batchRoot, reused: true }; }
    } catch {}
    await writeText(resolve(batchRoot, '批次配置.json'), Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
    await writeText(resolve(batchRoot, 'manifest.jsonl'), manifestJsonl);
    await writeText(resolve(batchRoot, '候选清单.csv'), candidatesCsv);
    if (rows.some((row) => row.generation_state !== 'stored')) await writeText(resolve(batchRoot, '失败记录.csv'), toCsv(rows.filter((row) => row.generation_state !== 'stored')));
    await writeText(resolve(batchRoot, '批次报告.json'), Buffer.from(JSON.stringify({ ...reportRest, archive: { ...complete, directory: batchRoot } }, null, 2) + '\n'));
    await writeText(resolve(batchRoot, 'COMPLETE.json'), Buffer.from(JSON.stringify({ ...complete, directory: batchRoot }, null, 2) + '\n'));
    const db = await this.db();
    try { db.prepare('INSERT OR REPLACE INTO archives VALUES(?,?,?,?,?,?)').run(id, locationId, batchRoot, fingerprint, JSON.stringify({ rows: rows.map((row) => ({ runId: row.variant_id, revision: row.review_revision, resultSha256: row.result_sha256 })) }), 'completed'); } finally { db.close(); }
    return { ...complete, directory: batchRoot, reused: false };
  }
  async verifyArchive(batchId) {
    const db = await this.db(); let record; try { record = await registry(db, 'archives', batchId); } finally { db.close(); }
    if (!record || record.state !== 'completed') throw Error('ARCHIVE_INCOMPLETE');
    const complete = JSON.parse(await readSafe(record.directory, 'COMPLETE.json')); const manifest = await readSafe(record.directory, 'manifest.jsonl'); const csv = await readSafe(record.directory, '候选清单.csv');
    if (complete.fingerprint !== record.fingerprint || complete.manifestSha256 !== sha(manifest) || complete.csvSha256 !== sha(csv)) throw Error('ARCHIVE_HASH_MISMATCH');
    const rows = manifest.toString('utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    if (rows.length !== complete.count) throw Error('ARCHIVE_COUNT_MISMATCH');
    for (const row of rows) {
      if (row.archive_source_path) { const bytes = await readSafe(record.directory, row.archive_source_path); if (sha(bytes) !== row.source_sha256) throw Error('ARCHIVE_IMAGE_HASH_MISMATCH'); }
      if (row.archive_result_path) { const bytes = await readSafe(record.directory, row.archive_result_path); if (sha(bytes) !== row.result_sha256) throw Error('ARCHIVE_IMAGE_HASH_MISMATCH'); }
    }
    return { batchId, count: rows.length, directory: record.directory, verified: true, training_eligible: false };
  }
  async deliverApproved({ batchId: id, locationId, confirmDestination }) {
    checkBatchId(id); if (confirmDestination !== true) throw Error('DELIVERY_CONFIRMATION_REQUIRED');
    const db = await this.db(); let record; try { record = await registry(db, 'archives', id); } finally { db.close(); }
    if (!record || record.state !== 'completed' || record.location_id !== locationId) throw Error('ARCHIVE_REQUIRED');
    await this.verifyArchive(id);
    const rows = (await readSafe(record.directory, 'manifest.jsonl')).toString('utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    if (rows.some((row) => ['defer', 'deferred'].includes(row.human_decision))) throw Error('DELIVERY_HUMAN_REVIEW_INCOMPLETE');
    const approved = rows.filter((row) => ['approve', 'approved'].includes(row.human_decision));
    if (!approved.length) throw Error('NO_APPROVED_CANDIDATES');
    const { openPilot } = await import('./service.mjs');
    for (const row of approved) {
      const run = await openPilot(row.variant_id);
      try { const artifact = run.ledger.artifact(row.artifact_id); if (artifact.status !== 'approved' || artifact.revision !== row.review_revision || artifact.sha256 !== row.result_sha256) throw Error('ARCHIVE_STALE'); }
      finally { run.ledger.close(); }
    }
    const versionId = `v-${sha(JSON.stringify(approved.map((row) => [row.variant_id, row.review_revision, row.result_sha256]))).slice(0, 16)}`;
    const directory = resolve(record.directory, '通过项交付', versionId); await ensureDir(directory);
    const manifest = toJsonl(approved); const csv = toCsv(approved);
    const marker = { versionId, batchId: id, count: approved.length, fingerprint: sha(manifest), manifestSha256: sha(manifest), csvSha256: sha(csv), createdAt: new Date().toISOString(), training_eligible: false };
    try {
      const prior = JSON.parse(await readFile(resolve(directory, 'COMPLETE.json'), 'utf8'));
      if (prior.fingerprint === marker.fingerprint) { const db = await this.db(); try { db.prepare('INSERT OR REPLACE INTO deliveries VALUES(?,?,?,?,?,?,?)').run(versionId, id, locationId, directory, marker.fingerprint, JSON.stringify({ rows: approved.map((row) => ({ runId: row.variant_id, revision: row.review_revision })) }), 'completed'); } finally { db.close(); } await this.revokeOtherVersions(record.directory, versionId); await this.verifyDelivery(versionId); return { ...prior, directory, reused: true }; }
    } catch {}
    await ensureDir(resolve(directory, '通过照片')); await ensureDir(resolve(directory, '对应原图'));
    for (const row of approved) {
      const target = await readSafe(record.directory, row.archive_result_path); const source = await readSafe(record.directory, row.archive_source_path);
      if (sha(target) !== row.result_sha256 || sha(source) !== row.source_sha256) throw Error('DELIVERY_IMAGE_HASH_MISMATCH');
      await writeImmutableFile(resolve(directory, '通过照片', `${row.variant_id}.png`), target);
      await writeImmutableFile(resolve(directory, '对应原图', `${row.variant_id}.png`), source);
    }
    await writeText(resolve(directory, '交付清单.csv'), csv);
    await writeText(resolve(directory, 'manifest.jsonl'), manifest);
    await writeText(resolve(directory, 'COMPLETE.json'), Buffer.from(JSON.stringify({ ...marker, directory }, null, 2) + '\n'));
    await this.revokeOtherVersions(record.directory, versionId);
    const db2 = await this.db();
    try { db2.prepare('INSERT OR REPLACE INTO deliveries VALUES(?,?,?,?,?,?,?)').run(versionId, id, locationId, directory, marker.fingerprint, JSON.stringify({ rows: approved.map((row) => ({ runId: row.variant_id, revision: row.review_revision })) }), 'completed'); } finally { db2.close(); }
    return { ...marker, directory, verified: true, reused: false };
  }
  async revokeOtherVersions(batchRoot, current) {
    let entries = []; try { entries = await readdir(resolve(batchRoot, '通过项交付'), { withFileTypes: true }); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === current) continue;
      const directory = resolve(batchRoot, '通过项交付', entry.name); const marker = resolve(directory, 'REVOKED.json');
      if (!(await lstat(marker).catch(() => null))) await writeText(marker, Buffer.from(JSON.stringify({ versionId: entry.name, reason: 'SUPERSEDED_BY_NEW_REVIEW', training_eligible: false }) + '\n'));
      const db = await this.db(); try { db.prepare("UPDATE deliveries SET state='revoked' WHERE version_id=?").run(entry.name); } finally { db.close(); }
    }
  }
  async verifyDelivery(versionId) {
    const db = await this.db(); let record; try { record = await registry(db, 'deliveries', versionId); } finally { db.close(); }
    if (!record || record.state !== 'completed') throw Error('DELIVERY_REVOKED');
    if (await lstat(resolve(record.directory, 'REVOKED.json')).catch(() => null)) throw Error('DELIVERY_REVOKED');
    const complete = JSON.parse(await readSafe(record.directory, 'COMPLETE.json')); const manifest = await readSafe(record.directory, 'manifest.jsonl'); const csv = await readSafe(record.directory, '交付清单.csv');
    if (complete.fingerprint !== record.fingerprint || complete.manifestSha256 !== sha(manifest) || complete.csvSha256 !== sha(csv)) throw Error('DELIVERY_HASH_MISMATCH');
    const rows = manifest.toString('utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    if (rows.length !== complete.count) throw Error('DELIVERY_COUNT_MISMATCH');
    for (const row of rows) {
      const target = await readSafe(record.directory, `通过照片/${row.variant_id}.png`); const source = await readSafe(record.directory, `对应原图/${row.variant_id}.png`);
      if (sha(target) !== row.result_sha256 || sha(source) !== row.source_sha256) throw Error('DELIVERY_IMAGE_HASH_MISMATCH');
    }
    return { versionId, count: rows.length, directory: record.directory, verified: true, training_eligible: false };
  }
  async revokeForRun(runId) {
    const db = await this.db(); const failures = [];
    try {
      const rows = db.prepare("SELECT * FROM deliveries WHERE state!='revoked'").all();
      for (const row of rows) if (JSON.parse(row.data).rows.some((item) => item.runId === runId)) {
        db.prepare("UPDATE deliveries SET state='revoked' WHERE version_id=?").run(row.version_id);
        try { await writeText(resolve(row.directory, 'REVOKED.json'), Buffer.from(JSON.stringify({ versionId: row.version_id, reason: 'HUMAN_REVIEW_REVISION_CHANGED', training_eligible: false }) + '\n')); } catch { failures.push(row.directory); }
      }
    } finally { db.close(); }
    return { offlineMarkersPending: failures, note: failures.length ? '目录离线或不可写；交付使用前必须在线校验。' : null };
  }
}
