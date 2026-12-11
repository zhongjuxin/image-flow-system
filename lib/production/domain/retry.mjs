// 失败分类：决定“可以自动重试”“必须先去查询”“只能人工核实”。
// 核心规则：凡是无法证明上游没有接受的失败，都不能自动重新发起收费生成。
export const ACTIONS = ['retry_submission', 'reconcile', 'retry_query', 'retry_download', 'new_attempt', 'stop'];

const BY_CODE = new Map([
  ['AUTH_FAILED', 'stop'],
  ['INVALID_REQUEST', 'stop'],
  ['CONTENT_REJECTED', 'stop'],
  ['BUDGET_EXCEEDED', 'stop'],
  ['CONFIG_CHANGED', 'stop'],
  ['RATE_LIMITED', 'retry_submission'],
  ['CONNECT_REFUSED', 'retry_submission'],
  ['DNS_FAILED', 'retry_submission'],
  ['SUBMIT_TIMEOUT', 'reconcile'],
  ['CONNECTION_RESET', 'reconcile'],
  ['AMBIGUOUS_5XX', 'reconcile'],
  ['UNKNOWN_ACCEPTANCE', 'reconcile'],
  ['QUERY_FAILED', 'retry_query'],
  ['QUERY_TIMEOUT', 'retry_query'],
  ['RESULT_EXPIRED', 'retry_query'],
  ['DOWNLOAD_FAILED', 'retry_download'],
  ['DOWNLOAD_HASH_MISMATCH', 'retry_download'],
  ['QUALITY_REJECTED', 'new_attempt'],
]);

export class RetryError extends Error {
  constructor(code) { super(code); this.name = 'RetryError'; }
}

export function classifyFailure({ code, acceptance = 'unknown', httpStatus = null, attemptsMade = 1, maxAttempts = 3 } = {}) {
  const action = BY_CODE.get(code);
  if (!action) throw new RetryError('UNKNOWN_FAILURE_CODE');
  if (typeof attemptsMade !== 'number' || typeof maxAttempts !== 'number' || maxAttempts < 1) throw new RetryError('INVALID_ATTEMPT_COUNT');

  // 429 只有在明确“未接受”时才可安全重发；其它一律先核实。
  if (action === 'retry_submission' && acceptance !== 'not_accepted') return { code, action: 'reconcile', httpStatus, exhausted: false };
  const retryable = ['retry_submission', 'retry_query', 'retry_download'].includes(action);
  if (retryable && attemptsMade >= maxAttempts) return { code, action: 'stop', httpStatus, exhausted: true };
  return { code, action, httpStatus, exhausted: false };
}

// 退避：指数增长并限制上界；jitter 由调用方提供 0..1 的随机数，便于测试确定化。
export function backoffMs({ attempt = 1, baseMs = 5000, maxMs = 30000, jitter = 0 }) {
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new RetryError('INVALID_ATTEMPT');
  if (typeof jitter !== 'number' || jitter < 0 || jitter > 1) throw new RetryError('INVALID_JITTER');
  const raw = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
  const floor = raw * (1 - jitter);
  return Math.round(Math.max(1000, floor));
}

// 查询预算：次数与截止时间同时限制，先到者生效；超限转入人工核实而不是重提。
export function canQuery({ queriesMade, queryLimit, nowMs, deadlineMs }) {
  if (queriesMade >= queryLimit) return { allowed: false, reason: 'QUERY_LIMIT' };
  if (nowMs >= deadlineMs) return { allowed: false, reason: 'DEADLINE' };
  return { allowed: true, reason: null };
}
