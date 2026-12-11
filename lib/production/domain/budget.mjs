// 费用使用整数微货币单位（1 单位 = 10^-6 货币），禁止浮点累加。
// 预留必须先于外部请求；只有在拿到账单语义明确的实际值后才结算。
export class BudgetError extends Error {
  constructor(code) { super(code); this.name = 'BudgetError'; }
}

function assertMicros(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new BudgetError(`INVALID_${name}`);
}

export class BudgetAccount {
  #limit;
  #reserved = 0;
  #settled = 0;
  #operations = new Map();

  constructor({ limitMicros, currency }) {
    assertMicros(limitMicros, 'LIMIT');
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) throw new BudgetError('INVALID_CURRENCY');
    this.#limit = limitMicros;
    this.currency = currency;
  }

  get limitMicros() { return this.#limit; }
  get reservedMicros() { return this.#reserved; }
  get settledMicros() { return this.#settled; }
  get availableMicros() { return this.#limit - this.#settled - this.#reserved; }

  // 预留是幂等的：同一 operationKey 重复调用不会重复占用。
  reserve(operationKey, amountMicros) {
    if (typeof operationKey !== 'string' || !operationKey) throw new BudgetError('INVALID_OPERATION_KEY');
    assertMicros(amountMicros, 'AMOUNT');
    const prior = this.#operations.get(operationKey);
    if (prior) {
      if (prior.amountMicros !== amountMicros) throw new BudgetError('OPERATION_CONFLICT');
      return { operationKey, amountMicros, state: prior.state };
    }
    if (amountMicros > this.availableMicros) throw new BudgetError('BUDGET_EXCEEDED');
    this.#reserved += amountMicros;
    this.#operations.set(operationKey, { amountMicros, state: 'reserved' });
    return { operationKey, amountMicros, state: 'reserved' };
  }

  // 结算实际金额不得超过已预留上界；超出必须重新预留，不能悄悄透支。
  settle(operationKey, actualMicros) {
    assertMicros(actualMicros, 'ACTUAL');
    const prior = this.#operations.get(operationKey);
    if (!prior) throw new BudgetError('NOT_RESERVED');
    if (prior.state === 'settled') {
      if (prior.settledMicros !== actualMicros) throw new BudgetError('OPERATION_CONFLICT');
      return { operationKey, settledMicros: actualMicros };
    }
    if (prior.state !== 'reserved') throw new BudgetError('NOT_RESERVED');
    if (actualMicros > prior.amountMicros) throw new BudgetError('SETTLE_EXCEEDS_RESERVATION');
    this.#reserved -= prior.amountMicros;
    this.#settled += actualMicros;
    prior.state = 'settled';
    prior.settledMicros = actualMicros;
    return { operationKey, settledMicros: actualMicros };
  }

  // 只有确认请求未被上游接受时才允许释放预留；unknown 不得释放。
  release(operationKey, { confirmedNotAccepted } = {}) {
    const prior = this.#operations.get(operationKey);
    if (!prior) throw new BudgetError('NOT_RESERVED');
    if (prior.state === 'released') return { operationKey, state: 'released' };
    if (prior.state === 'settled') throw new BudgetError('ALREADY_SETTLED');
    if (confirmedNotAccepted !== true) throw new BudgetError('RELEASE_REQUIRES_EVIDENCE');
    this.#reserved -= prior.amountMicros;
    prior.state = 'released';
    return { operationKey, state: 'released' };
  }
}
