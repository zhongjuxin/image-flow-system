import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

const canonical = (value) => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])) : value;

export function planCacheKey({ sourceSha256, scenario, model, promptVersion, rule = null, providerId = '' }) {
  return createHash('sha256').update(JSON.stringify(canonical({ contractVersion: 'vision-images-v2', sourceSha256, scenario, model, promptVersion, rule, providerId }))).digest('hex');
}

// 规划缓存独立于 Pilot 台账，避免再改业务库结构；键包含原图、场景、模型与提示词版本。
export class VisionCache {
  #db;
  constructor(path) {
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS plan_cache(key TEXT PRIMARY KEY,data TEXT NOT NULL,created_at INTEGER NOT NULL);');
  }
  get(key) {
    const row = this.#db.prepare('SELECT data FROM plan_cache WHERE key=?').get(key);
    if (!row) return null;
    try { return JSON.parse(row.data); } catch { return null; }
  }
  put(key, plan) { this.#db.prepare('INSERT OR REPLACE INTO plan_cache VALUES(?,?,?)').run(key, JSON.stringify(plan), Date.now()); }
  close() { this.#db.close(); }
}
