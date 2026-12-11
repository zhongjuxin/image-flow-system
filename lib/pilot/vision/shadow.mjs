export function summarizeShadow(records = []) {
  const eligible = records.filter((row) => ['pass', 'fail', 'uncertain'].includes(row.ai) && ['approve', 'reject'].includes(row.human) && row.instructionKnown !== false);
  const count = (predicate) => eligible.filter(predicate).length;
  const falseAccept = count((row) => row.ai === 'pass' && row.human === 'reject');
  const falseReject = count((row) => row.ai === 'fail' && row.human === 'approve');
  const uncertain = count((row) => row.ai === 'uncertain');
  const negatives = count((row) => row.human === 'reject'); const positives = count((row) => row.human === 'approve');
  const aiPass = count((row) => row.ai === 'pass'); const aiFail = count((row) => row.ai === 'fail');
  const decided = aiPass + aiFail;
  const agree = count((row) => (row.ai === 'pass' && row.human === 'approve') || (row.ai === 'fail' && row.human === 'reject'));
  const elapsed = eligible.filter((row) => Number.isFinite(row.ms) && row.ms >= 0);
  const ratio = (n, d) => d ? +(n / d).toFixed(4) : null;
  return {
    total: records.length, evaluable: eligible.length, excluded: records.length - eligible.length,
    falseAccept, falseReject, uncertain, humanPositive: positives, humanNegative: negatives,
    falseAcceptRate: ratio(falseAccept, negatives), falseRejectRate: ratio(falseReject, positives),
    falseAcceptRateEvaluable: negatives > 0, falseRejectRateEvaluable: positives > 0,
    aiPassErrorRate: ratio(falseAccept, aiPass), aiFailErrorRate: ratio(falseReject, aiFail),
    uncertainRatio: ratio(uncertain, eligible.length) ?? 0, agreement: ratio(agree, decided),
    averageMs: elapsed.length ? Math.round(elapsed.reduce((sum, row) => sum + row.ms, 0) / elapsed.length) : null,
    approvedByAi: 0, mode: 'shadow_only',
  };
}

export function evaluateShadowGate({ summary, minSample = 300, minNegative = 30, maxFalseAcceptRate = 0.05, maxUncertainRatio = 0.3 }) {
  if (!summary || summary.evaluable < minSample) return { decision: 'insufficient', reason: 'INSUFFICIENT_EVALUABLE_PAIRS' };
  if (!summary.falseAcceptRateEvaluable || summary.humanNegative < minNegative) return { decision: 'insufficient', reason: 'NEGATIVE_SAMPLES_MISSING' };
  if (summary.falseAcceptRate > maxFalseAcceptRate) return { decision: 'fail', reason: 'FALSE_ACCEPT_TOO_HIGH' };
  if (summary.uncertainRatio > maxUncertainRatio) return { decision: 'fail', reason: 'UNCERTAIN_TOO_HIGH' };
  return { decision: 'pass', reason: null, auto_approve_permitted: false, note: '只评估建议质量，不批准数据或训练用途。' };
}
