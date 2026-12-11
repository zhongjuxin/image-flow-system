// 生产生成尝试的状态机。核心不变量：unknown 只能凭查询或对账证据离开，
// 任何自动流程都不得把 unknown 当成“可安全重发”。
export const ATTEMPT_STATES = ['queued', 'submitting', 'submitted', 'running', 'generated', 'stored', 'unknown', 'failed', 'cancelled'];

const TRANSITIONS = {
  queued: ['submitting', 'cancelled'],
  submitting: ['submitted', 'running', 'generated', 'unknown', 'failed'],
  submitted: ['running', 'generated', 'failed', 'unknown', 'cancelled'],
  running: ['generated', 'failed', 'unknown', 'cancelled'],
  generated: ['stored', 'cancelled'],
  stored: [],
  unknown: ['submitted', 'running', 'generated', 'failed'],
  failed: ['queued'],
  cancelled: [],
};

const TERMINAL = new Set(['stored', 'failed', 'cancelled']);
const CHARGE_RISK = new Set(['submitting', 'submitted', 'running', 'unknown']);

export class AttemptStateError extends Error {
  constructor(code) { super(code); this.name = 'AttemptStateError'; }
}

export function canTransition(from, to) {
  return Boolean(TRANSITIONS[from]?.includes(to));
}

export function isTerminal(state) {
  return TERMINAL.has(state);
}

// 仍可能产生或已产生上游计费的尝试：即使本地不知道结果，也必须继续占用预算与并发。
export function holdsChargeRisk(state) {
  return CHARGE_RISK.has(state);
}

export function createAttempt({ attemptId, taskId, attemptNo, idempotencyKey, now = 0 }) {
  if (typeof attemptId !== 'string' || !attemptId) throw new AttemptStateError('INVALID_ATTEMPT_ID');
  if (typeof taskId !== 'string' || !taskId) throw new AttemptStateError('INVALID_TASK_ID');
  if (!Number.isSafeInteger(attemptNo) || attemptNo < 1) throw new AttemptStateError('INVALID_ATTEMPT_NO');
  if (typeof idempotencyKey !== 'string' || !idempotencyKey) throw new AttemptStateError('INVALID_IDEMPOTENCY_KEY');
  return { attemptId, taskId, attemptNo, idempotencyKey, state: 'queued', providerJobId: null, createdAt: now, updatedAt: now };
}

export function transition(attempt, next, { now = 0, evidence = null } = {}) {
  if (!ATTEMPT_STATES.includes(next)) throw new AttemptStateError('INVALID_STATE');
  if (!canTransition(attempt.state, next)) throw new AttemptStateError('INVALID_STATE');
  // 离开 unknown 必须有查询或对账证据，避免“本地猜上游失败”导致重复付费。
  if (attempt.state === 'unknown' && !evidence) throw new AttemptStateError('UNKNOWN_REQUIRES_EVIDENCE');
  return { ...attempt, state: next, updatedAt: now, lastEvidence: evidence ?? attempt.lastEvidence ?? null };
}

// 提交前允许发送收费请求的唯一入口判断。
export function assertSubmittable(attempt) {
  if (attempt.state !== 'queued') throw new AttemptStateError('INVALID_STATE');
  return true;
}

// 自动重试只对“安全且未确认接受”的失败开放。
export function assertAutomaticallyRetryable(attempt) {
  if (attempt.state !== 'failed') throw new AttemptStateError('INVALID_STATE');
  return true;
}
