import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { TokenBucket } from '../production/domain/limits.mjs';
import { backoffMs, canQuery } from '../production/domain/retry.mjs';

export class ProviderControl {
  #db; #policy;
  constructor(path, { accountId, capacity, refillPerMs, queryLimit = 20, queryDeadlineMs = 600000 }) {
    if (typeof accountId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(accountId) || !Number.isSafeInteger(queryLimit) || queryLimit < 1 || queryLimit > 100 || !Number.isSafeInteger(queryDeadlineMs) || queryDeadlineMs < 1000 || queryDeadlineMs > 86400000) throw new Error('INVALID_PROVIDER_POLICY');
    new TokenBucket({ capacity, refillPerMs });
    this.#policy = { accountId, capacity, refillPerMs, queryLimit, queryDeadlineMs };
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,tokens REAL NOT NULL,last INTEGER,cooldown_until INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS queries(account TEXT NOT NULL,key TEXT NOT NULL,count INTEGER NOT NULL DEFAULT 0,deadline INTEGER NOT NULL,next_at INTEGER NOT NULL,PRIMARY KEY(account,key));');
      const fingerprint = createHash('sha256').update(JSON.stringify(this.#policy)).digest('hex');
      this.#tx(() => {
        this.#db.prepare('INSERT OR IGNORE INTO accounts(id,fingerprint,tokens) VALUES(?,?,?)').run(accountId, fingerprint, capacity);
        if (this.#account().fingerprint !== fingerprint) throw new Error('PROVIDER_CONFIG_CHANGED');
      });
    } catch (error) { this.#db.close(); throw error; }
  }
  close() { this.#db.close(); }
  #tx(fn) { this.#db.exec('BEGIN IMMEDIATE'); try { const result = fn(); this.#db.exec('COMMIT'); return result; } catch (error) { this.#db.exec('ROLLBACK'); throw error; } }
  #account() { return this.#db.prepare('SELECT * FROM accounts WHERE id=?').get(this.#policy.accountId); }
  takeSubmission({ now = Date.now() } = {}) {
    return this.#tx(() => {
      const row = this.#account(); const current = Math.max(now, row.last ?? now);
      if (current < row.cooldown_until) return { ok: false, reason: 'PROVIDER_COOLDOWN', waitMs: row.cooldown_until - current };
      const bucket = new TokenBucket({ ...this.#policy, now: current, tokens: row.tokens, last: row.last ?? current });
      const result = bucket.take(1, current); const snapshot = bucket.snapshot();
      this.#db.prepare('UPDATE accounts SET tokens=?,last=? WHERE id=?').run(snapshot.tokens, snapshot.last, row.id);
      return result;
    });
  }
  cooldown({ retryAfterMs, now = Date.now() }) {
    if (!Number.isSafeInteger(retryAfterMs) || retryAfterMs < 0 || retryAfterMs > 86400000) throw new Error('INVALID_RETRY_AFTER');
    this.#db.prepare('UPDATE accounts SET cooldown_until=MAX(cooldown_until,?) WHERE id=?').run(now + retryAfterMs, this.#policy.accountId);
  }
  beginQuery(key, { now = Date.now() } = {}) {
    if (typeof key !== 'string' || !key || key.length > 200) throw new Error('INVALID_QUERY_KEY');
    this.#db.prepare('INSERT OR IGNORE INTO queries(account,key,deadline,next_at) VALUES(?,?,?,?)').run(this.#policy.accountId, key, now + this.#policy.queryDeadlineMs, now);
  }
  takeQuery(key, { now = Date.now() } = {}) {
    return this.#tx(() => {
      this.beginQuery(key, { now });
      const row = this.#db.prepare('SELECT * FROM queries WHERE account=? AND key=?').get(this.#policy.accountId, key);
      const allowed = canQuery({ queriesMade: row.count, queryLimit: this.#policy.queryLimit, nowMs: now, deadlineMs: row.deadline });
      if (!allowed.allowed) return { ok: false, reason: allowed.reason === 'DEADLINE' ? 'QUERY_DEADLINE' : 'QUERY_LIMIT', waitMs: 0 };
      if (now < row.next_at) return { ok: false, reason: 'QUERY_WAIT', waitMs: row.next_at - now };
      const next = now + backoffMs({ attempt: row.count + 1 });
      this.#db.prepare('UPDATE queries SET count=count+1,next_at=? WHERE account=? AND key=?').run(next, row.account, key);
      return { ok: true, waitMs: 0 };
    });
  }
}
