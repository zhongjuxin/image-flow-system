import { mkdir, readFile, writeFile, realpath, stat, lstat, access } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { OfflineLedger } from './offline-ledger.mjs';
import { inspectPng, inspectTaskFiles } from './files.mjs';
import { root, loadConfig, loadTasks } from '../scripts/common.mjs';
import { makePng } from '../scripts/build-fixtures.mjs';

const digest = (value) => createHash('sha256').update(value).digest('hex');
function safeId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(id) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id)) throw new Error('INVALID_RUN_ID');
}
async function safeDirectory(base, name) {
  const parent = await realpath(base);
  const child = resolve(parent, name);
  await mkdir(child, { recursive: true });
  if ((await lstat(child)).isSymbolicLink() || await realpath(child) !== child) throw new Error('UNSAFE_DIRECTORY');
  return child;
}
async function checkedFile(base, path, limits) {
  const parent = await realpath(base);
  const full = await realpath(resolve(parent, path));
  const rel = relative(parent, full);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('UNSAFE_IMAGE_PATH');
  const info = await stat(full);
  if (!info.isFile() || info.size > limits.max_input_bytes) throw new Error('INVALID_IMAGE_SIZE');
  const bytes = await readFile(full);
  return { bytes, metadata: inspectPng(bytes, limits) };
}
function csvCell(value) {
  let string = value === null ? '' : String(value);
  if (/^[\s]*[=+@-]/.test(string) || /^[\t\r\n]/.test(string)) string = `'${string}`;
  return `"${string.replaceAll('"', '""')}"`;
}
function toCsv(rows) {
  if (!rows.length) return 'mode,training_eligible\r\n';
  const fields = Object.keys(rows[0]);
  return [fields.map(csvCell).join(','), ...rows.map((row) => fields.map((field) => csvCell(row[field])).join(','))].join('\r\n') + '\r\n';
}

export async function verifySimulationExport(directory, limits) {
  let complete;
  try { complete = JSON.parse(await readFile(resolve(directory, 'COMPLETE.json'), 'utf8')); }
  catch { throw new Error('INCOMPLETE_EXPORT'); }
  const manifest = await readFile(resolve(directory, 'manifest.jsonl'), 'utf8');
  if (complete.mode !== 'simulation_only' || complete.training_eligible !== false || digest(manifest) !== complete.manifest_sha256) throw new Error('INVALID_EXPORT_MANIFEST');
  const csv = await readFile(resolve(directory, 'manifest.csv'), 'utf8');
  if (digest(csv) !== complete.csv_sha256) throw new Error('CSV_INTEGRITY_MISMATCH');
  const rows = manifest.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  if (csv !== toCsv(rows)) throw new Error('CSV_INTEGRITY_MISMATCH');
  const groups = new Map();
  const sourceHashes = new Map();
  const ids = new Set();
  for (const row of rows) {
    if (row.mode !== 'simulation_only' || row.training_eligible !== false || !row.review_id || !row.attempt_id || !row.task_id || !row.instruction || !row.artifact_id || !['train', 'validation', 'test'].includes(row.split) || ids.has(row.artifact_id)) throw new Error('INVALID_EXPORT_LINEAGE');
    ids.add(row.artifact_id);
    if (groups.has(row.source_group_id) && groups.get(row.source_group_id) !== row.split) throw new Error('SOURCE_CONFLICT');
    groups.set(row.source_group_id, row.split);
    if (sourceHashes.has(row.source_sha256) && sourceHashes.get(row.source_sha256) !== row.source_group_id) throw new Error('SOURCE_CONFLICT');
    sourceHashes.set(row.source_sha256, row.source_group_id);
    for (const field of ['source', 'output']) {
      if (!/^images\/[A-Za-z0-9_-]+\.png$/.test(row[`${field}_path`])) throw new Error('UNSAFE_IMAGE_PATH');
      const image = await checkedFile(directory, row[`${field}_path`], limits);
      if (image.metadata.sha256 !== row[`${field}_sha256`]) throw new Error('IMAGE_HASH_MISMATCH');
    }
  }
  const summary = JSON.parse(await readFile(resolve(directory, 'summary.json'), 'utf8'));
  if (rows.length !== complete.count || rows.length !== summary.count || summary.mode !== 'simulation_only' || summary.training_eligible !== false) throw new Error('INVALID_EXPORT_SUMMARY');
  return { count: rows.length, rows, mode: 'simulation_only', training_eligible: false };
}

export async function openOfflineRun(id, { create = true } = {}) {
  safeId(id);
  const runtime = resolve(root, 'runtime-data');
  await mkdir(runtime, { recursive: true });
  if ((await lstat(runtime)).isSymbolicLink()) throw new Error('UNSAFE_DIRECTORY');
  const simulation = await safeDirectory(runtime, 'simulation');
  const candidate = resolve(simulation, id);
  if (!create) {
    try { await access(resolve(candidate, 'ledger.sqlite')); }
    catch { throw new Error('RUN_NOT_FOUND'); }
  }
  const directory = await safeDirectory(simulation, id);
  const dbPath = resolve(directory, 'ledger.sqlite');
  try { if ((await lstat(dbPath)).isSymbolicLink()) throw new Error('UNSAFE_DATABASE'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const config = await loadConfig();
  const ledger = new OfflineLedger({ config, path: dbPath });
  const limits = config[2];

  async function initialize() {
    const tasks = await loadTasks();
    const files = await inspectTaskFiles(tasks, root, limits);
    const result = ledger.register(tasks, files, { max_requests: 3, max_candidates: 3, max_attempts_per_task: 2 });
    for (const task of tasks) {
      if (!ledger.snapshot().attempts.some((row) => row.task_id === task.task_id)) ledger.createAttempt(task.task_id);
    }
    return { ...result, task_count: tasks.length, directory };
  }

  async function saveMockResult(attemptId) {
    const attempt = ledger.getAttempt(attemptId);
    if (attempt.status !== 'generated') throw new Error('INVALID_STATE');
    const index = ledger.snapshot().tasks.findIndex((task) => task.task_id === attempt.task_id);
    const bytes = makePng((index + 1) % 3);
    const metadata = inspectPng(bytes, limits);
    const outputDirectory = await safeDirectory(directory, 'outputs');
    const path = resolve(outputDirectory, `${attemptId}.png`);
    try { await writeFile(path, bytes, { flag: 'wx' }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await checkedFile(directory, `outputs/${attemptId}.png`, limits).catch(() => null);
      if (!existing || existing.metadata.sha256 !== metadata.sha256) throw new Error('OUTPUT_CONFLICT');
    }
    return ledger.recordArtifact(attemptId, { ...metadata, path: `outputs/${attemptId}.png` });
  }

  async function simulate(taskId, scenario = 'normal') {
    if (!['normal', 'download-failed', 'response-lost', 'async-pending'].includes(scenario)) throw new Error('MOCK_ONLY');
    const attempt = ledger.snapshot().attempts.filter((row) => row.task_id === taskId).at(-1);
    if (!attempt) throw new Error('NOT_FOUND');
    ledger.beginSubmission(attempt.attempt_id);
    if (scenario === 'response-lost') return ledger.transition(attempt.attempt_id, 'unknown');
    ledger.recordSubmission(attempt.attempt_id, `mock-${attempt.attempt_id}`);
    if (scenario === 'async-pending') return ledger.transition(attempt.attempt_id, 'running');
    ledger.transition(attempt.attempt_id, 'generated');
    if (scenario === 'download-failed') return ledger.getAttempt(attempt.attempt_id);
    return saveMockResult(attempt.attempt_id);
  }

  async function resume() {
    let saved = 0;
    for (const row of ledger.recoveryPlan()) {
      if (row.action === 'poll_mock_job') ledger.transition(row.attempt_id, 'generated');
      if (['poll_mock_job', 'save_mock_result'].includes(row.action)) { await saveMockResult(row.attempt_id); saved++; }
    }
    return { saved, remaining: ledger.recoveryPlan(), mode: 'simulation_only', api_call_permitted: false };
  }

  function review(artifactId, decision, actor, reason) {
    const previous = ledger.snapshot().reviews.find((row) => row.artifact_id === artifactId);
    if (previous) {
      if (previous.decision === decision && previous.actor === actor && previous.reason === reason) return previous;
      throw new Error('REVIEW_ALREADY_CONSUMED');
    }
    const ticket = ledger.issueReview(artifactId);
    return ledger.decideReview({ token: ticket.token, decision, actor, reason });
  }

  async function exportSimulation(mode = 'simulation_only', exportId = `export-${randomUUID()}`) {
    if (mode !== 'simulation_only') throw new Error('MOCK_ONLY');
    safeId(exportId);
    const rows = ledger.exportRows(mode);
    const files = [];
    for (const row of rows) {
      const source = await checkedFile(root, row.source_path, limits);
      const output = await checkedFile(directory, row.output_path, limits);
      if (source.metadata.sha256 !== row.source_sha256 || output.metadata.sha256 !== row.output_sha256) throw new Error('IMAGE_HASH_MISMATCH');
      files.push({ source: source.bytes, output: output.bytes });
    }
    const exportBase = await safeDirectory(directory, 'exports');
    const target = resolve(exportBase, exportId);
    try { await mkdir(target); }
    catch (error) { if (error.code === 'EEXIST') throw new Error('EXPORT_EXISTS'); throw error; }
    await mkdir(resolve(target, 'images'));
    const packaged = [];
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      const sourcePath = `images/${row.artifact_id}-source.png`;
      const outputPath = `images/${row.artifact_id}-output.png`;
      await writeFile(resolve(target, sourcePath), files[index].source, { flag: 'wx' });
      await writeFile(resolve(target, outputPath), files[index].output, { flag: 'wx' });
      packaged.push({ ...row, source_path: sourcePath, output_path: outputPath });
    }
    const manifest = packaged.map((row) => JSON.stringify(row)).join('\n') + (packaged.length ? '\n' : '');
    const summary = { schema_version: '1.0', mode: 'simulation_only', training_eligible: false, count: packaged.length, excluded_count: ledger.snapshot().artifacts.length - packaged.length, note: 'Technical fixtures only. No API generation or human quality acceptance.' };
    await writeFile(resolve(target, 'manifest.jsonl'), manifest, { flag: 'wx' });
    await writeFile(resolve(target, 'manifest.csv'), toCsv(packaged), { flag: 'wx' });
    await writeFile(resolve(target, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
    ledger.recordExport(exportId, packaged);
    await writeFile(resolve(target, 'COMPLETE.json'), JSON.stringify({ mode: 'simulation_only', training_eligible: false, count: packaged.length, manifest_sha256: digest(manifest), csv_sha256: digest(toCsv(packaged)) }) + '\n', { flag: 'wx' });
    const verified = await verifySimulationExport(target, limits);
    return { ...verified, directory: target };
  }

  return { directory, ledger, initialize, simulate, resume, review, export: exportSimulation };
}
