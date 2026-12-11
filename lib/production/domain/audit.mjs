// 质量抽检统计。用途：在“自动通过”之后用独立抽样估计缺陷率上界，
// 不能把零缺陷解释成总体零缺陷，也不能只看总体均值。
export class AuditError extends Error {
  constructor(code) { super(code); this.name = 'AuditError'; }
}

function assertCounts(defects, n) {
  if (!Number.isSafeInteger(n) || n < 1) throw new AuditError('INVALID_SAMPLE_SIZE');
  if (!Number.isSafeInteger(defects) || defects < 0 || defects > n) throw new AuditError('INVALID_DEFECT_COUNT');
}

function logChoose(n, k) {
  let total = 0;
  for (let index = 1; index <= k; index++) total += Math.log(n - k + index) - Math.log(index);
  return total;
}

// 二项分布累积概率 P(X <= k | n, p)
export function binomialCdf(k, n, p) {
  if (p <= 0) return 1;
  if (p >= 1) return k >= n ? 1 : 0;
  let sum = 0;
  for (let index = 0; index <= k; index++) sum += Math.exp(logChoose(n, index) + index * Math.log(p) + (n - index) * Math.log(1 - p));
  return Math.min(1, sum);
}

// 精确单侧上界：求使 P(X<=defects | p) = alpha 的 p。
export function defectRateUpperBound({ defects, n, alpha = 0.05 }) {
  assertCounts(defects, n);
  if (typeof alpha !== 'number' || alpha <= 0 || alpha >= 1) throw new AuditError('INVALID_ALPHA');
  if (defects === n) return 1;
  let low = 0;
  let high = 1;
  for (let iteration = 0; iteration < 200; iteration++) {
    const mid = (low + high) / 2;
    if (binomialCdf(defects, n, mid) > alpha) low = mid;
    else high = mid;
  }
  return high;
}

// 零缺陷所需的抽检量：使 1-alpha^(1/n) <= target。
export function zeroDefectSampleSize({ targetUpperBound, alpha = 0.05 }) {
  if (typeof targetUpperBound !== 'number' || targetUpperBound <= 0 || targetUpperBound >= 1) throw new AuditError('INVALID_TARGET');
  return Math.ceil(Math.log(alpha) / Math.log(1 - targetUpperBound));
}

// 放行门槛：以抽样上界与门槛比较；样本不足时要求继续抽检，不借其他类别结果。
export function evaluateGate({ defects, n, maxUpperBound, alpha = 0.05, minSample = 1 }) {
  assertCounts(defects, n);
  if (n < minSample) return { decision: 'insufficient', upperBound: null, reason: 'SAMPLE_TOO_SMALL' };
  const upperBound = defectRateUpperBound({ defects, n, alpha });
  return { decision: upperBound <= maxUpperBound ? 'pass' : 'fail', upperBound, reason: null };
}

// 分层抽样：每层按冻结总数与比例计算配额，使用确定性种子，便于复现审计。
export function stratifiedSample({ strata, fraction, seed = 1, maxPerStratum = Infinity }) {
  if (!Array.isArray(strata) || !strata.length) throw new AuditError('INVALID_STRATA');
  if (typeof fraction !== 'number' || fraction <= 0 || fraction > 1) throw new AuditError('INVALID_FRACTION');
  let state = seed >>> 0;
  const next = () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32; };
  const picked = [];
  for (const stratum of strata) {
    if (typeof stratum?.key !== 'string' || !Number.isSafeInteger(stratum.total) || stratum.total < 0) throw new AuditError('INVALID_STRATUM');
    const quota = Math.min(Math.ceil(stratum.total * fraction), Math.floor(maxPerStratum), stratum.total);
    const chosen = new Set();
    let guard = 0;
    while (chosen.size < quota && guard < quota * 200) {
      chosen.add(Math.floor(next() * stratum.total));
      guard++;
    }
    const indexes = [...chosen].sort((a, b) => a - b).map((index) => `${stratum.key}#${index}`);
    picked.push({ key: stratum.key, quota, indexes });
  }
  return { seed, strata: picked, total: picked.reduce((sum, entry) => sum + entry.quota, 0) };
}
