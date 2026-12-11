import { createHash } from 'node:crypto';
import { makePng } from '../../../scripts/build-fixtures.mjs';

export class FakeImageProvider {
  mode = 'simulation_only';
  constructor({ scenario = 'ok', delayMs = 0 } = {}) {
    if (!['ok', 'rate_limited', 'accepted_then_disconnect', 'download_fails_once', 'download_always_fails', 'corrupt'].includes(scenario)) throw new Error('INVALID_FAKE_SCENARIO');
    this.scenario = scenario; this.delayMs = delayMs; this.acceptedCount = 0; this.downloadCount = 0; this.active = 0; this.maxActive = 0; this.jobs = new Map(); this.downloaded = new Set();
  }
  async submit({ attemptId, idempotencyKey }) {
    if (!idempotencyKey) throw new Error('IDEMPOTENCY_KEY_REQUIRED');
    const prior = this.jobs.get(idempotencyKey); if (prior) return prior;
    if (this.scenario === 'rate_limited') throw Object.assign(new Error('RATE_LIMITED'), { code: 'RATE_LIMITED', acceptance: 'not_accepted' });
    this.acceptedCount++; this.active++; this.maxActive = Math.max(this.active, this.maxActive);
    try { if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs)); }
    finally { this.active--; }
    const job = { providerJobId: `fake-${attemptId}`, status: 'completed', attemptId, idempotencyKey };
    this.jobs.set(idempotencyKey, job);
    if (this.scenario === 'accepted_then_disconnect') throw Object.assign(new Error('CONNECTION_RESET'), { code: 'CONNECTION_RESET', acceptance: 'unknown' });
    return job;
  }
  async fetchJob(job) { if (!job?.providerJobId?.startsWith('fake-')) throw new Error('INVALID_FAKE_JOB'); return job; }
  async download(job) {
    this.downloadCount++;
    if (this.scenario === 'download_always_fails' || (this.scenario === 'download_fails_once' && !this.downloaded.has(job.providerJobId))) {
      this.downloaded.add(job.providerJobId);
      throw Object.assign(new Error('DOWNLOAD_FAILED'), { code: 'DOWNLOAD_FAILED' });
    }
    if (this.scenario === 'corrupt') return Buffer.from('not an image');
    const seed = createHash('sha256').update(job.attemptId).digest()[0];
    return makePng(seed % 3);
  }
}
