// 账号级限流与并发槽位。所有 Worker 共享同一实例所代表的状态；
// 真实实现以数据库行为准，本模块只定义语义并供测试。
export class LimitError extends Error {
  constructor(code) { super(code); this.name = 'LimitError'; }
}

export class TokenBucket {
  #capacity;
  #refillPerMs;
  #tokens;
  #last;

  constructor({ capacity, refillPerMs, now = 0, tokens = capacity, last = now }) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new LimitError('INVALID_CAPACITY');
    if (typeof refillPerMs !== 'number' || !Number.isFinite(refillPerMs) || refillPerMs <= 0) throw new LimitError('INVALID_REFILL');
    this.#capacity = capacity;
    this.#refillPerMs = refillPerMs;
    if (!Number.isFinite(tokens) || tokens < 0 || tokens > capacity || !Number.isSafeInteger(last) || last < 0) throw new LimitError('INVALID_BUCKET_STATE');
    this.#tokens = tokens;
    this.#last = last;
  }

  #refill(now) {
    if (!Number.isFinite(now) || now < this.#last) throw new LimitError('CLOCK_WENT_BACKWARDS');
    const gained = (now - this.#last) * this.#refillPerMs;
    this.#tokens = Math.min(this.#capacity, this.#tokens + gained);
    this.#last = now;
  }

  snapshot() { return { tokens: this.#tokens, last: this.#last }; }

  available(now) {
    this.#refill(now);
    return Math.floor(this.#tokens);
  }

  // 令牌不足时返回等待毫秒数；调用方据此推迟任务，不忙循环。
  take(count = 1, now = 0) {
    if (!Number.isSafeInteger(count) || count < 1) throw new LimitError('INVALID_COUNT');
    this.#refill(now);
    if (this.#tokens >= count) {
      this.#tokens -= count;
      return { ok: true, waitMs: 0 };
    }
    const deficit = count - this.#tokens;
    return { ok: false, waitMs: Math.ceil(deficit / this.#refillPerMs) };
  }
}

const SLOT_KINDS = new Set(['in_flight', 'running', 'unknown']);

// 并发槽位区分三种占用：HTTP 在途、上游运行中、状态未知。
// 只有 in_flight 会随响应结束而释放；unknown 必须显式对账后才释放。
export class ProviderSlots {
  #max;
  #slots = new Map();

  constructor({ max }) {
    if (!Number.isSafeInteger(max) || max < 1) throw new LimitError('INVALID_MAX');
    this.#max = max;
  }

  get max() { return this.#max; }
  get used() { return this.#slots.size; }
  get available() { return this.#max - this.#slots.size; }

  occupy(id, kind) {
    if (typeof id !== 'string' || !id) throw new LimitError('INVALID_SLOT_ID');
    if (!SLOT_KINDS.has(kind)) throw new LimitError('INVALID_SLOT_KIND');
    const existing = this.#slots.get(id);
    if (existing) {
      if (existing === kind) return existing;
      throw new LimitError('SLOT_STATE_CONFLICT');
    }
    if (this.#slots.size >= this.#max) throw new LimitError('SLOT_LIMIT');
    this.#slots.set(id, kind);
    return kind;
  }

  transition(id, kind) {
    if (!SLOT_KINDS.has(kind)) throw new LimitError('INVALID_SLOT_KIND');
    const existing = this.#slots.get(id);
    if (!existing) throw new LimitError('SLOT_NOT_HELD');
    // unknown 是保守占用：既不能自动降级，也不能自动释放。
    if (existing === 'unknown' && kind !== 'unknown') throw new LimitError('UNKNOWN_REQUIRES_RECONCILIATION');
    this.#slots.set(id, kind);
    return kind;
  }

  release(id, { reconciled = false } = {}) {
    const existing = this.#slots.get(id);
    if (!existing) throw new LimitError('SLOT_NOT_HELD');
    if (existing === 'unknown' && reconciled !== true) throw new LimitError('UNKNOWN_REQUIRES_RECONCILIATION');
    this.#slots.delete(id);
  }

  kindOf(id) { return this.#slots.get(id) ?? null; }
}
