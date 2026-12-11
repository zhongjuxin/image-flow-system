// 导出准入：只有“真实生产调用 + 有效授权 + 当前 revision 的人审通过 + 质量门槛放行”
// 同时满足的样本才能进入训练导出。模拟数据永远不可通过。
export class ExportError extends Error {
  constructor(code) { super(code); this.name = 'ExportError'; }
}

const HEX64 = /^[a-f0-9]{64}$/;
const SPLITS = new Set(['train', 'validation', 'test']);

function requireText(value, code) {
  if (typeof value !== 'string' || !value.trim()) throw new ExportError(code);
}

export function assertExportableRow(row, { policyPassed } = {}) {
  if (!row || typeof row !== 'object') throw new ExportError('INVALID_EXPORT_ROW');
  if (row.mode !== 'production') throw new ExportError('MOCK_ONLY');
  if (policyPassed !== true) throw new ExportError('QUALITY_GATE_BLOCKED');
  requireText(row.artifact_id, 'INVALID_ARTIFACT');
  requireText(row.attempt_id, 'INVALID_ATTEMPT');
  requireText(row.task_id, 'INVALID_TASK');
  requireText(row.source_id, 'INVALID_SOURCE');
  requireText(row.source_group_id, 'INVALID_SOURCE_GROUP');
  requireText(row.instruction, 'INVALID_INSTRUCTION');
  requireText(row.review_id, 'INVALID_REVIEW');
  requireText(row.quality_policy_version, 'INVALID_POLICY');
  requireText(row.model_id, 'INVALID_MODEL');
  if (!SPLITS.has(row.split)) throw new ExportError('INVALID_SPLIT');
  if (!HEX64.test(row.source_sha256 ?? '')) throw new ExportError('INVALID_SOURCE_HASH');
  if (!HEX64.test(row.target_sha256 ?? '')) throw new ExportError('INVALID_TARGET_HASH');
  if (row.review_decision !== 'approve') throw new ExportError('REVIEW_NOT_APPROVED');
  if (row.review_artifact_revision !== row.artifact_revision) throw new ExportError('STALE_REVIEW');
  if (row.review_revoked === true) throw new ExportError('REVIEW_REVOKED');
  if (row.source_upload_authorized !== true) throw new ExportError('UPLOAD_NOT_AUTHORIZED');
  if (row.training_use_authorized !== true) throw new ExportError('TRAINING_NOT_AUTHORIZED');
  if (row.storage_state !== 'stored') throw new ExportError('ARTIFACT_NOT_STORED');
  // training_eligible 必须是服务端计算结果，客户端传入的 false/true 都不作为准入依据。
  if (row.training_eligible !== true) throw new ExportError('NOT_ELIGIBLE');
  return true;
}

// 整包校验：同一原图组只能出现在一个划分，同一哈希不能冒充不同分组。
export function assertExportSet(rows, { policyPassed } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) throw new ExportError('EMPTY_EXPORT');
  const groups = new Map();
  const hashes = new Map();
  const artifacts = new Set();
  for (const row of rows) {
    assertExportableRow(row, { policyPassed });
    if (artifacts.has(row.artifact_id)) throw new ExportError('DUPLICATE_ARTIFACT');
    artifacts.add(row.artifact_id);
    const knownSplit = groups.get(row.source_group_id);
    if (knownSplit && knownSplit !== row.split) throw new ExportError('SOURCE_CONFLICT');
    groups.set(row.source_group_id, row.split);
    const knownGroup = hashes.get(row.source_sha256);
    if (knownGroup && knownGroup !== row.source_group_id) throw new ExportError('SOURCE_CONFLICT');
    hashes.set(row.source_sha256, row.source_group_id);
  }
  return { count: rows.length, groups: groups.size };
}
