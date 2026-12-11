export function checkReadiness(config, { generation = null, vision = null, single = null } = {}) {
  const missing = [];
  const requireText = (key, value = config[key]) => {
    if (typeof value !== 'string' || value.trim().length === 0) missing.push(key);
  };
  if (config.schema_version !== '1.0') missing.push('schema_version');
  if (config.status !== 'approved_for_pilot') missing.push('status');
  for (const key of ['training_target', 'documentation_url', 'request_example_ref', 'success_response_ref', 'failure_response_ref', 'submit_endpoint', 'model_id', 'authentication_type', 'n8n_version', 'owner', 'approved_by', 'approved_at']) requireText(key);
  for (const key of ['reference_image_edit_verified', 'credential_bound_in_n8n', 'limits_documented', 'billing_documented', 'recovery_semantics_documented', 'source_upload_authorized', 'output_training_permitted', 'data_policy_approved', 'deployment_approved', 'access_control_verified']) if (config[key] !== true) missing.push(key);
  if (!['multipart', 'json_base64', 'authorized_url'].includes(config.input_transport)) missing.push('input_transport');
  if (!['url', 'base64', 'binary'].includes(config.output_transport)) missing.push('output_transport');
  if (!['sync', 'async'].includes(config.execution_mode)) missing.push('execution_mode');
  if (config.execution_mode === 'async') requireText('query_endpoint');
  const budget = config.test_budget;
  if (budget?.approved !== true) missing.push('test_budget.approved');
  for (const key of ['max_requests', 'max_candidates']) if (!Number.isSafeInteger(budget?.[key]) || budget[key] < 1 || budget[key] > (budget?.mode === 'request_count' ? 1000 : 3)) missing.push(`test_budget.${key}`);
  if (budget?.mode !== 'request_count') {
    if (typeof budget?.max_cost !== 'number' || !Number.isFinite(budget.max_cost) || budget.max_cost <= 0) missing.push('test_budget.max_cost');
    if (typeof budget?.currency !== 'string' || !/^[A-Z]{3}$/.test(budget.currency)) missing.push('test_budget.currency');
  }
  if (config.approved_at && !Number.isFinite(Date.parse(config.approved_at))) missing.push('approved_at');
  return {
    ready_for_adapter_implementation: missing.length === 0,
    api_call_permitted: false,
    batch_permitted: false,
    training_eligible: false,
    limited_samples: { generation_authorized: generation?.approved === true && generation?.source_upload_authorized === true, generation_model: generation?.model ?? null, vision_authorized: vision?.approved === true && vision?.source_upload_authorized === true, vision_model: vision?.model ?? null, budget_mode: generation?.budgetMode ?? null, base_request_limit: generation?.maxRequests ?? null, retention_verified: generation?.retention_verified === true, note: '小样授权与正式接入资料独立；此状态不验证结果文件、不新增调用权限、不授予训练用途。' },
    single_task: { configured: single?.p4Acceptance === 'engineering_and_human_review' && single?.batch_permitted === false && single?.training_eligible === false && single?.auto_approve_permitted === false, delivery: single?.delivery ?? null, categories: single?.categories ?? [], requires_bound_stage_approval: true, requires_available_quota: true, statistical_quality_verified: false, api_call_permitted: false },
    missing: [...new Set(missing)],
    note: '这只是资料完整性检查，不能证明条款或审批真实有效，也不会启用收费调用；必须人工核验证据并实现实际适配器。',
  };
}
