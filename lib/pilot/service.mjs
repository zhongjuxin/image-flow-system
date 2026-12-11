import { mkdir, lstat, access, realpath, stat, readFile, writeFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PilotLedger } from './ledger.mjs';
import { PilotRunner } from './runner.mjs';
import { FakeImageProvider } from './providers/fake.mjs';
import { buildPilotTasks } from './tasks.mjs';
import { root } from '../../scripts/common.mjs';
import { exportPilot, recoverPilotExport, verifyExportForUse, syncRevokedExports } from './export.mjs';
import { createSingleTask, singleStatus, approveSingle, pauseSingle, selectSingleVariant, bindSingleGroup, singleQuota } from './single.mjs';
import { readIndexedImage } from './vision/dataset.mjs';
import { SecureHttpsTransport } from './providers/secure-transport.mjs';
import { BatchController } from './batches.mjs';
import { MaterialWorkspace, workspaceOptions } from './materials.mjs';
import { ArchiveStore } from './delivery.mjs';
import { reportBatch } from './batch-report.mjs';

export function validRunId(id) { if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(id) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id)) throw new Error('INVALID_RUN_ID'); return id; }
async function directory(id, create) {
  validRunId(id); const base = resolve(root, 'runtime-data'); await mkdir(base, { recursive: true }); if ((await lstat(base)).isSymbolicLink()) throw new Error('UNSAFE_RUNTIME_ROOT');
  const home = resolve(base, 'pilot'); await mkdir(home, { recursive: true }); if ((await lstat(home)).isSymbolicLink()) throw new Error('UNSAFE_RUNTIME_ROOT');
  const target = resolve(home, id); if (create) await mkdir(target, { recursive: true }); else await access(resolve(target, 'ledger.sqlite')).catch(() => { throw new Error('RUN_NOT_FOUND'); });
  if ((await lstat(target)).isSymbolicLink()) throw new Error('UNSAFE_RUNTIME_ROOT');
  try { if ((await lstat(resolve(target, 'ledger.sqlite'))).isSymbolicLink()) throw new Error('UNSAFE_DATABASE'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return target;
}
export async function openPilot(id) { const path = await directory(id, false); return { directory: path, ledger: new PilotLedger(resolve(path, 'ledger.sqlite')) }; }
export async function createPilot({ runId = `pilot-${randomUUID()}`, count = 20, concurrency = 4, scenario = 'ok', maxRequests = count } = {}) {
  if (!Number.isSafeInteger(count) || count < 1 || count > 1000 || !Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8 || !Number.isSafeInteger(maxRequests) || maxRequests < count || maxRequests > 3000) throw new Error('INVALID_PILOT_OPTIONS');
  new FakeImageProvider({ scenario }); const path = await directory(runId, true); const ledger = new PilotLedger(resolve(path, 'ledger.sqlite'));
  try {
    const config = { count, concurrency, scenario, ...(maxRequests !== count ? { maxRequests, budgetMicros: maxRequests } : {}), mode: 'simulation_only' }; const configPath = resolve(path, 'config.json');
    try { await writeFile(configPath, JSON.stringify(config) + '\n', { flag: 'wx' }); } catch (error) { if (error.code !== 'EEXIST') throw error; if (JSON.stringify(JSON.parse(await readFile(configPath, 'utf8'))) !== JSON.stringify(config)) throw new Error('CONFIG_CHANGED_USE_NEW_RUN'); }
    ledger.configure({ maxRequests, budgetMicros: maxRequests, unitReserveMicros: 1 }); ledger.register(await buildPilotTasks({ count }));
    return { run_id: runId, stats: ledger.stats(), mode: 'simulation_only', api_call_permitted: false, training_eligible: false };
  } finally { ledger.close(); }
}
async function singleSettings() {
  const policy = JSON.parse(await readFile(resolve(root, 'config/pilot-single.json'), 'utf8'));
  const rules = JSON.parse(await readFile(resolve(root, policy.rules), 'utf8'));
  const generation = JSON.parse(await readFile(resolve(root, policy.generationConfig), 'utf8'));
  return { policy, rules, generation };
}
export class PilotService {
  active = new Map(); errors = new Map();
  constructor({ env = process.env, transport = null, probeHome = resolve(root, 'runtime-data/pilot-real'), groupHome = resolve(root, 'runtime-data/single-groups'), batchHome, manifestHome, materialHome, deliveryHome, deliveryLocation, archiveHome, archiveLocation } = {}) {
    this.env = env; this.transport = transport; this.probeHome = probeHome; this.groupHome = groupHome;
    this.batches = new BatchController({ home: batchHome, manifests: manifestHome, service: this });
    this.materials = new MaterialWorkspace(materialHome ? { home: materialHome } : {});
    this.deliveries = new ArchiveStore({ ...(archiveHome ?? deliveryHome ? { home: archiveHome ?? deliveryHome } : {}), ...(archiveLocation ?? deliveryLocation ? { location: archiveLocation ?? deliveryLocation } : {}) });
  }
  async preparationOptions() {
    const options = await workspaceOptions();
    const check = async (path) => { try { const info = await lstat(resolve(root, path)); return info.isDirectory() && !info.isSymbolicLink(); } catch { return false; } };
    const sources = []; for (const source of options.sources) sources.push({ ...source, available: await check(source.path) });
    const archives = []; for (const item of options.archives) archives.push({ ...item, available: await check(item.path) });
    return { ...options, sources, archives, credentials: { image: Boolean(this.env.IMAGE_API_KEY), vision: Boolean(this.env.VISION_API_KEY) }, hostWindows: process.platform === 'win32', no_external_calls: true };
  }
  async singleSources() {
    const { policy, rules } = await singleSettings(); const index = JSON.parse(await readFile(resolve(root, policy.snapshot), 'utf8'));
    if (resolve(index.source_root) !== resolve(rules.source_root)) throw new Error('DATASET_ROOT_CONFLICT');
    return { items: index.sources.filter((row) => policy.categories.includes(row.category) && row.validation === 'valid_png').map(({ id, category, source_group_id, sha256 }) => ({ id, category, source_group_id, sha256 })), categories: policy.categories, batch_permitted: false };
  }
  async p5Batch() {
    const batch = JSON.parse(await readFile(resolve(root, 'config/pilot-p5-batch.json'), 'utf8'));
    const entries = [];
    for (const entry of batch.entries) {
      for (const variant of entry.variants) {
        let status = null;
        try { status = await this.singleStatus(variant.runId); }
        catch (error) { if (!['RUN_NOT_FOUND', 'SINGLE_NOT_FOUND'].includes(error.message)) throw error; }
        let artifact = null;
        if (status) { const page = await this.artifacts(variant.runId, { limit: 1 }); artifact = page.items[0] ?? null; }
        entries.push({
          run_id: variant.runId, entry: entry.key, category: entry.category,
          instruction: status?.contract?.instruction ?? null,
          source_sha256: status?.contract?.source?.sha256 ?? null,
          output_sha256: status?.stages?.generate?.result?.sha256 ?? null,
          source_url: status ? `/api/pilot/runs/${variant.runId}/single/source` : null,
          target_url: artifact ? `/api/pilot/runs/${variant.runId}/artifacts/${artifact.artifact_id}/target` : null,
          artifact_id: artifact?.artifact_id ?? null, revision: artifact?.revision ?? null,
          status: artifact?.status ?? 'not_ready', reviewed: status?.stages?.review?.state === 'reviewed',
          ai: status?.stages?.review?.result ?? null,
        });
      }
    }
    return { batch_id: batch.id, count: entries.length, entries, batch_permitted: false, training_eligible: false, auto_approve_permitted: false };
  }
  async createSingle({ runId, sourceId, category, instruction, collection, operationId = null, quotaApproval = null }) {
    if (typeof instruction !== 'string' || instruction.length > 4000 || !['calibration', 'unassigned'].includes(collection)) throw new Error('INVALID_SINGLE_INPUT');
    const { policy, rules, generation } = await singleSettings(); const index = JSON.parse(await readFile(resolve(root, policy.snapshot), 'utf8'));
    const source = index.sources.find((row) => row.id === sourceId && row.category === category);
    if (!source || !policy.categories.includes(category) || resolve(index.source_root) !== resolve(rules.source_root) || resolve(source.root) !== resolve(rules.source_root)) throw new Error('SINGLE_SOURCE_CONFLICT');
    const selectedRule = rules.categories.find((row) => row.category === category); if (!selectedRule || rules.approved !== true) throw new Error('RULES_NOT_APPROVED');
    const rule = { ...selectedRule, ...rules.common, approved: true, version: rules.version };
    const { currentCandidates } = await import('./vision/candidates.mjs');
    const { readSampleEvidence } = await import('./vision/closeout.mjs');
    for (const candidate of await currentCandidates(root)) {
      const evidence = await readSampleEvidence(candidate.directory);
      const indexed = index.sources.find((row) => row.sha256 === evidence.source.sha256);
      if (indexed) await bindSingleGroup(this.groupHome, { sha256: indexed.sha256, source_group_id: indexed.source_group_id }, 'calibration');
    }
    const path = await directory(runId, true); const sourceBytes = await readIndexedImage(source);
    const result = await createSingleTask({ directory: path, sourceBytes, source, instruction: instruction || null, collection, policy, generation, rule, groupHome: this.groupHome, operationId, quotaApproval });
    return { run_id: runId, ...result, quota: await singleQuota(this.probeHome, generation.maxRequests) };
  }
  async singleImage(id) { const path = await directory(id, false); const state = await singleStatus(path); const bytes = await readFile(resolve(root, state.contract.source.path)); const { inspectPng } = await import('../files.mjs'); if (inspectPng(bytes, { max_input_bytes: 10 * 1024 * 1024, max_pixels: 25000000 }).sha256 !== state.contract.source.sha256) throw new Error('SINGLE_SOURCE_CONFLICT'); return bytes; }
  async singleStatus(id) { const status = await singleStatus(await directory(id, false)); return { run_id: id, ...status, quota: await singleQuota(this.probeHome, status.contract.generation.maxRequests) }; }
  async approveSingle(id, input) { return approveSingle({ home: await directory(id, false), ...input }); }
  async selectVariant(id, { runId, variantIndex, operationId = null, quotaApproval = null }) { const home = await directory(id, false); const target = await directory(runId, true); return { run_id: runId, ...await selectSingleVariant({ home, directory: target, variantIndex, groupHome: this.groupHome, operationId, quotaApproval }) }; }
  async resumeSingle(id) { const home = await directory(id, false); await pauseSingle(home, false); const run = await openPilot(id); try { run.ledger.setPaused(false); } finally { run.ledger.close(); } return this.singleStatus(id); }
  async executeSingle(id, { stage, stageBudget = null }) {
    if (this.active.has(id)) throw new Error('RUN_BUSY'); this.active.set(id, { preparing: true });
    try {
      const home = await directory(id, false); const current = await singleStatus(home);
      const transport = this.transport ?? new SecureHttpsTransport({ allowedHosts: current.contract.generation.allowedHosts, timeoutMs: 300000 });
      const promise = PilotRunner.runSingle({ home, stage, env: this.env, transport, probeHome: this.probeHome, stageBudget });
      this.active.set(id, { single: true, promise });
      const result = await promise;
      return { run_id: id, ...result, training_eligible: false, batch_permitted: false };
    } finally { this.active.delete(id); }
  }
  async start(id) {
    if (this.active.has(id)) throw new Error('RUN_BUSY'); this.active.set(id, { preparing: true }); let run;
    try {
      run = await openPilot(id);
      if (run.ledger.mode() !== 'simulation_only') throw new Error('REAL_SINGLE_TASK_REQUIRED');
      let config;
      try { config = JSON.parse(await readFile(resolve(run.directory, 'config.json'), 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; config = JSON.parse(await readFile(resolve(run.directory, 'cli-config.json'), 'utf8')); }
      const runner = new PilotRunner({ ledger: run.ledger, provider: new FakeImageProvider({ scenario: config.scenario, delayMs: 3 }), runDirectory: run.directory, concurrency: config.concurrency, maxRequests: config.maxRequests ?? config.count, budgetMicros: config.budgetMicros ?? config.count });
      run.ledger.setPaused(false); const promise = runner.runAll().catch((error) => { this.errors.set(id, /^[A-Z_]+$/.test(error.message) ? error.message : 'RUN_FAILED'); }).finally(() => { run.ledger.close(); this.active.delete(id); }); this.active.set(id, { runner, promise }); return { run_id: id, status: 'running', mode: 'simulation_only', api_call_permitted: false };
    } catch (error) { run?.ledger.close(); this.active.delete(id); throw error; }
  }
  async pause(id) { const path = await directory(id, false); try { await lstat(resolve(path, 'single.sqlite')); await pauseSingle(path); } catch (error) { if (error.code !== 'ENOENT') throw error; } const run = await openPilot(id); try { run.ledger.setPaused(true); } finally { run.ledger.close(); } this.active.get(id)?.runner?.pause(); return { run_id: id, status: 'pausing' }; }
  async status(id) { const run = await openPilot(id); try { const stats = run.ledger.stats(); return { run_id: id, stats, active: this.active.has(id), last_error: this.errors.get(id) ?? null, exports: run.ledger.pageExports({ limit: 20 }), mode: stats.mode, training_eligible: false, api_call_permitted: false }; } finally { run.ledger.close(); } }
  async review(id, input) { const run = await openPilot(id); try {
    if (input.decision === 'approve') {
      try { await lstat(resolve(run.directory, 'single.sqlite')); const state = await singleStatus(run.directory); if (state.stages.review.state !== 'reviewed') throw new Error('AI_REVIEW_REQUIRED'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const review = run.ledger.review(input); await syncRevokedExports(run);
    try { await this.deliveries.revokeForRun(id); } catch { review.delivery_registry_unavailable = true; }
    return review; } finally { run.ledger.close(); } }
  async attempts(id, query) { const run = await openPilot(id); try { return run.ledger.pageAttempts(query); } finally { run.ledger.close(); } }
  async reconciliations(id, query) { const run = await openPilot(id); try { return run.ledger.pageReconciliations(query); } finally { run.ledger.close(); } }
  async reconcile(id, input) { const run = await openPilot(id); try { return run.ledger.reconcile(input); } finally { run.ledger.close(); } }
  async redo(id, input) { const run = await openPilot(id); try { if (run.ledger.mode() === 'production') throw new Error('REAL_SINGLE_TASK_REQUIRED'); return run.ledger.redo(input); } finally { run.ledger.close(); } }
  async recoverExport(id, exportId) { const run = await openPilot(id); try { await syncRevokedExports(run); return await recoverPilotExport({ ...run, exportId }); } finally { run.ledger.close(); } }
  async verifyExport(id, exportId) { const run = await openPilot(id); try { await syncRevokedExports(run); return await verifyExportForUse({ ...run, exportId }); } finally { run.ledger.close(); } }
  async artifacts(id, query) { const run = await openPilot(id); try { const page = run.ledger.pageArtifacts(query); try { await lstat(resolve(run.directory, 'single.sqlite')); const state = await singleStatus(run.directory); for (const item of page.items) item.ai_review = state.stages.review; } catch (error) { if (error.code !== 'ENOENT') throw error; } return page; } finally { run.ledger.close(); } }
  async export(id) {
    const run = await openPilot(id);
    try {
      for (const item of run.ledger.pageExports({ limit: 200 })) if (item.state === 'completed') {
        try { const checked = await verifyExportForUse({ ...run, exportId: item.export_id }); if (checked.count === run.ledger.stats().approved) return { ...checked, export_id: item.export_id, directory: resolve(run.directory, 'exports', item.export_id), reused: true }; } catch {}
      }
      const pending = run.ledger.pageExports({ limit: 200 }).find((item) => ['frozen', 'exporting', 'publishing'].includes(item.state));
      if (pending) return recoverPilotExport({ ...run, exportId: pending.export_id });
      return await exportPilot(run);
    } finally { run.ledger.close(); }
  }
  async exportRuns(ids) {
    const rows = [];
    for (const id of ids) {
      let run;
      try { run = await openPilot(id); if (!run.ledger.stats().approved) { rows.push({ run_id: id, status: 'not_approved' }); continue; } }
      catch (error) { if (error.message === 'RUN_NOT_FOUND') { rows.push({ run_id: id, status: 'not_started' }); continue; } throw error; }
      finally { run?.ledger.close(); }
      rows.push({ run_id: id, ...await this.export(id) });
    }
    return { rows, count: rows.reduce((sum, row) => sum + (row.count ?? 0), 0), training_eligible: false };
  }
  async exportP5() { const batch = JSON.parse(await readFile(resolve(root, 'config/pilot-p5-batch.json'), 'utf8')); return this.exportRuns(batch.entries.flatMap((e) => e.variants.map((v) => v.runId))); }
  async batchReport(id) { return reportBatch(this, this.batches.with(id, (ledger) => ledger.manifest())); }
  async archiveBatch(id, input) { return this.deliveries.archive({ batchId: id, manifest: this.batches.with(id, (ledger) => ledger.manifest()), service: this, ...input }); }
  async deliverBatch(id, input) { return this.deliveries.deliverApproved({ batchId: id, ...input }); }
  async verifyArchive(id) { return this.deliveries.verifyArchive(id); }
  async verifyDelivery(versionId) { return this.deliveries.verifyDelivery(versionId); }
  async exportBatch(id) { const manifest = this.batches.with(id, (l) => l.manifest()); return this.exportRuns(manifest.entries.flatMap((e) => e.variants.map((v) => v.runId))); }
  async stop() { for (const [id, entry] of this.active) { if (entry.single) await this.pause(id); else entry.runner?.pause(); } await Promise.allSettled([...this.active.values()].map((entry) => entry.promise)); }
}
export async function readPilotImage(run, artifactId, kind) { const artifact = run.ledger.artifact(artifactId); const task = run.ledger.task(artifact.task_id); const base = await realpath(kind === 'source' ? root : run.directory); const path = await realpath(resolve(base, kind === 'source' ? task.source_path : artifact.path)); const rel = relative(base, path); if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('UNSAFE_IMAGE_PATH'); const metadata = await stat(path); if (!metadata.isFile() || metadata.size > 10 * 1024 * 1024) throw new Error('INVALID_IMAGE'); return readFile(path); }
