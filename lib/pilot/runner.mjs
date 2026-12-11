import { readFile, statfs } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { inspectPng } from '../files.mjs';
import { imageLimits } from './tasks.mjs';
import { root } from '../../scripts/common.mjs';
import { publishImage } from './publication.mjs';

export class PilotRunner {
  #active = false;
  #pause = false;
  constructor({ ledger, provider, runDirectory, concurrency = 4, maxRequests = 1000, downloadAttempts = 3, budgetMicros = 1000000, unitReserveMicros = 1, providerControl = null, billing = null }) {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 16) throw new Error('INVALID_CONCURRENCY');
    if (!Number.isSafeInteger(downloadAttempts) || downloadAttempts < 1 || downloadAttempts > 5) throw new Error('INVALID_DOWNLOAD_ATTEMPTS');
    this.ledger = ledger; this.provider = provider; this.runDirectory = runDirectory; this.concurrency = concurrency; this.maxRequests = maxRequests; this.downloadAttempts = downloadAttempts; this.budgetMicros = budgetMicros; this.unitReserveMicros = unitReserveMicros; this.providerControl = providerControl; this.billing = billing;
  }
  static async runSingle(options) { const { executeSingle } = await import('./single.mjs'); return executeSingle(options); }
  assertProductionReady({ apiKey }) {
    if (!apiKey) throw new Error('API_KEY_REQUIRED');
    throw new Error('REAL_GENERATION_DISABLED_SETUP_ONLY');
  }
  pause() { this.#pause = true; this.ledger.setPaused(true); }
  async #save(attempt, counters, owner) {
    const job = attempt.job;
    let bytes;
    for (let index = 0; index < this.downloadAttempts; index++) {
      try { bytes = await this.provider.download(job); break; }
      catch { if (index === this.downloadAttempts - 1) { this.ledger.updateAttempt(attempt.attempt_id, { state: 'generated', error: 'DOWNLOAD_FAILED' }, owner); counters.downloadFailed++; return; } }
    }
    try { inspectPng(bytes, imageLimits); }
    catch { this.ledger.updateAttempt(attempt.attempt_id, { state: 'failed', error: 'INVALID_IMAGE' }, owner); counters.failed++; return; }
    const published = await publishImage({ directory: this.runDirectory, attemptId: attempt.attempt_id, bytes, assertLease: () => this.ledger.assertRun(owner) });
    this.ledger.addArtifact(attempt.attempt_id, published, owner, { settle: !this.billing });
    counters.stored++;
  }
  async #one(task, owner, counters) {
    let attempt = this.ledger.createAttempt(task, owner);
    if (attempt.state === 'stored' || attempt.state === 'unknown' || attempt.state === 'failed') { counters.skipped++; return; }
    if (attempt.state === 'queued') {
      let source;
      if (this.providerControl) { const gate = this.providerControl.takeSubmission(); if (!gate.ok) { counters.skipped++; return; } }
      try {
        const { stat } = await import('node:fs/promises');
        const sourcePath = resolve(root, task.source_path);
        const info = await stat(sourcePath);
        if (!info.isFile() || info.size > imageLimits.max_input_bytes) throw new Error('SOURCE_CHANGED');
        source = await readFile(sourcePath);
        if (createHash('sha256').update(source).digest('hex') !== task.source_sha256) throw new Error('SOURCE_CHANGED');
        inspectPng(source, imageLimits);
      } catch { this.ledger.updateAttempt(attempt.attempt_id, { state: 'failed', error: 'SOURCE_CHANGED' }, owner); counters.failed++; return; }
      try { attempt = this.ledger.reserveSubmission(attempt.attempt_id, owner, this.concurrency); }
      catch (error) {
        if (['REQUEST_LIMIT', 'BUDGET_EXCEEDED', 'RUN_PAUSED', 'CONCURRENCY_LIMIT'].includes(error.message)) { counters.skipped++; return; }
        throw error;
      }
      counters.submitted++;
      let result;
      try { result = await this.provider.submit({ attemptId: attempt.attempt_id, idempotencyKey: attempt.idempotencyKey, source, task: { ...task, instruction: attempt.instruction } }); }
      catch (error) {
        if (error.retryAfterMs && this.providerControl) this.providerControl.cooldown({ retryAfterMs: error.retryAfterMs });
        if (error.acceptance === 'not_accepted') { this.ledger.notAccepted(attempt.attempt_id, 'PROVIDER_NOT_ACCEPTED', owner); counters.failed++; }
        else { this.ledger.updateAttempt(attempt.attempt_id, { state: 'unknown', error: 'UNKNOWN_ACCEPTANCE' }, owner); counters.unknown++; }
        return;
      }
      attempt = this.ledger.updateAttempt(attempt.attempt_id, { state: 'submitted', job: result, accepted: true }, owner);
    }
    if (attempt.state === 'submitted') {
      if (this.providerControl) { const gate = this.providerControl.takeQuery(attempt.idempotencyKey); if (!gate.ok) { if (gate.reason === 'QUERY_LIMIT' || gate.reason === 'QUERY_DEADLINE') { this.ledger.updateAttempt(attempt.attempt_id, { state: 'unknown', error: gate.reason }, owner); counters.unknown++; } return; } }
      let result;
      try { result = await this.provider.fetchJob(attempt.job); }
      catch { counters.queryFailed++; return; }
      if (result.status !== 'completed') { counters.queryFailed++; return; }
      attempt = this.ledger.updateAttempt(attempt.attempt_id, { state: 'generated', job: result }, owner);
    }
    try { await this.#save(attempt, counters, owner); }
    catch (error) {
      this.ledger.updateAttempt(attempt.attempt_id, { state: 'generated', error: /^[A-Z_]+$/.test(error.message) ? error.message : 'SAVE_FAILED' }, owner);
      counters.saveFailed++;
    }
  }
  async runAll() {
    if (this.#active) throw new Error('RUN_BUSY');
    if (this.provider.mode !== this.ledger.mode()) throw new Error('MODE_MISMATCH');
    if (this.provider.mode !== 'simulation_only') throw new Error('REAL_GENERATION_DISABLED_SETUP_ONLY');
    this.ledger.configure({ maxRequests: this.maxRequests, budgetMicros: this.budgetMicros, unitReserveMicros: this.unitReserveMicros });
    if (this.billing) this.ledger.configureBilling(this.billing);
    const disk = await statfs(this.runDirectory);
    if (disk.bavail * disk.bsize < 100 * 1024 * 1024) throw new Error('INSUFFICIENT_DISK');
    const owner = this.ledger.acquireRun(randomUUID()); this.#active = true; this.#pause = false;
    const counters = { submitted: 0, stored: 0, unknown: 0, failed: 0, skipped: 0, downloadFailed: 0, queryFailed: 0, saveFailed: 0 };
    const heartbeat = setInterval(() => { try { this.ledger.heartbeat(owner); } catch { this.#pause = true; } }, 10000);
    try {
      let cursor = '';
      while (!this.#pause && !this.ledger.isPaused()) {
        const page = this.ledger.pageTasks({ cursor, limit: 100 });
        if (!page.items.length) break;
        let index = 0;
        const errors = [];
        const work = async () => {
          try { while (!this.#pause && !this.ledger.isPaused() && index < page.items.length) { const task = page.items[index++]; await this.#one(task, owner, counters); } }
          catch (error) { this.#pause = true; errors.push(error); }
        };
        await Promise.allSettled(Array.from({ length: Math.min(this.concurrency, page.items.length) }, work));
        if (errors.length) throw errors[0];
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      return counters;
    } finally {
      clearInterval(heartbeat);
      try { this.ledger.releaseRun(owner); } finally { this.#active = false; }
    }
  }
  async resume() { return this.runAll(); }
}
