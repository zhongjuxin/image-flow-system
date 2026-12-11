export function validateSchema(value, schema, path = '$') {
  const errors = [];
  const fail = (message) => errors.push({ path, message });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if ('const' in schema && !same(value, schema.const)) fail('不符合固定值要求');
  if (schema.enum && !schema.enum.some((option) => same(value, option))) fail('不在允许值列表中');
  const types = {
    object: value !== null && typeof value === 'object' && !Array.isArray(value),
    array: Array.isArray(value), string: typeof value === 'string',
    boolean: typeof value === 'boolean', integer: Number.isSafeInteger(value),
    number: typeof value === 'number' && Number.isFinite(value),
  };
  if (schema.type && !types[schema.type]) {
    fail(`必须为 ${schema.type}`);
    return errors;
  }
  if (schema.type === 'object') {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push({ path: `${path}.${key}`, message: '缺少必填字段' });
    }
    for (const key of Object.keys(value)) {
      const child = schema.properties && Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
      if (child) errors.push(...validateSchema(value[key], child, `${path}.${key}`));
      else if (schema.additionalProperties === false) errors.push({ path, message: '包含未开放字段' });
    }
  }
  if (schema.type === 'array') {
    if (value.length < (schema.minItems ?? 0)) fail('数组项目不足');
    if (value.length > (schema.maxItems ?? Infinity)) fail('数组项目过多');
    if (schema.uniqueItems && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) fail('数组不能包含重复项目');
    if (schema.items) value.forEach((item, index) => errors.push(...validateSchema(item, schema.items, `${path}[${index}]`)));
  }
  if (schema.type === 'string') {
    const length = [...value].length;
    if (length < (schema.minLength ?? 0) || length > (schema.maxLength ?? Infinity)) fail('字符串长度不符合要求');
    if (value.trim().length === 0) fail('不能是空白字符串');
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) fail('字符串格式不合法');
  }
  if (schema.type === 'integer' || schema.type === 'number') {
    if (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) fail('数值超出允许范围');
  }
  return errors;
}

export function isSafeInputPath(value) {
  return typeof value === 'string'
    && /^(inputs|examples\/images)\/[A-Za-z0-9_/-]+\.png$/.test(value)
    && !value.split('/').some((part) => part === '.' || part === '..' || part === '')
    && !value.split('/').some((part) => /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

export function preflight(tasks, schema, preset, limits) {
  const errors = [];
  const blockers = new Set(['真实 API 仍禁用；必须完成阶段 0 核准和独立接入验证']);
  if (!Array.isArray(tasks) || tasks.length === 0) return { valid: false, api_call_permitted: false, errors: [{ path: '$', message: '至少需要一条任务' }], blockers: [...blockers], prepared_tasks: [] };
  if (!Number.isSafeInteger(limits.max_tasks) || !Number.isSafeInteger(limits.max_total_candidates) || !Number.isSafeInteger(limits.max_candidates_per_task) || limits.max_tasks < 1 || limits.max_total_candidates < 1 || limits.max_candidates_per_task < 1 || limits.real_api_enabled !== false) {
    errors.push({ path: '$limits', message: '离线限额无效或试图启用真实 API' });
  }
  if (tasks.length > limits.max_tasks) errors.push({ path: '$', message: '任务数量超过离线批次上限' });
  if (preset.status !== 'offline_only' || preset.model !== null || preset.provider_ref !== null || preset.require_pre_approval !== true || preset.require_post_review !== true || preset.candidate_count !== 1 || Object.keys(preset.parameters ?? {}).length !== 0) {
    errors.push({ path: '$preset', message: '离线预设必须保持未绑定接口、空参数和双重人工关口' });
  }
  const ids = new Set();
  const groups = new Map();
  const sources = new Map();
  const paths = new Map();
  const batchIds = new Set();
  const prepared = [];
  let candidates = 0;
  tasks.forEach((task, index) => {
    const path = `$[${index}]`;
    const taskErrors = validateSchema(task, schema, path);
    errors.push(...taskErrors);
    if (taskErrors.length) return;
    batchIds.add(task.batch_id);
    if (ids.has(task.task_id)) errors.push({ path, message: '同一输入中 task_id 重复；未进行任何生成' });
    ids.add(task.task_id);
    if (task.preset_id !== preset.preset_id) errors.push({ path, message: '未知预设' });
    if (task.candidate_count > limits.max_candidates_per_task) errors.push({ path, message: '候选数量超过限制' });
    candidates += task.candidate_count;
    for (const image of task.input_images) {
      if (!isSafeInputPath(image)) errors.push({ path: `${path}.input_images`, message: '仅允许受控目录内的相对 PNG 路径' });
      const previousPath = paths.get(image);
      if (previousPath && previousPath !== task.source_id) errors.push({ path, message: '同一图片路径不能声明不同 source_id' });
      paths.set(image, task.source_id);
    }
    const signature = JSON.stringify([task.source_group_id, task.split, task.input_images]);
    if (sources.has(task.source_id) && sources.get(task.source_id) !== signature) errors.push({ path, message: '同一原图的路径、分组和划分必须一致' });
    sources.set(task.source_id, signature);
    if (groups.has(task.source_group_id) && groups.get(task.source_group_id) !== task.split) errors.push({ path, message: '同源分组不能跨训练、验证或测试划分' });
    groups.set(task.source_group_id, task.split);
    if (!task.rights.external_upload_authorized) blockers.add('至少一条任务未获得图片对外上传授权');
    if (!task.rights.training_use_authorized) blockers.add('至少一条任务未确认原图训练用途授权');
    prepared.push({ ...task, original_instruction: task.instruction, generation_instruction: task.instruction, preset_version: preset.preset_version, parameters: {}, status: 'offline_validated' });
  });
  if (batchIds.size > 1) errors.push({ path: '$', message: '一次预检只接受同一批次' });
  if (candidates > limits.max_total_candidates) errors.push({ path: '$', message: '总候选数量超过离线上限' });
  return {
    schema_version: '1.0', mode: 'offline_preflight', valid: errors.length === 0,
    api_call_permitted: false, generated_image_count: 0,
    task_count: tasks.length, candidate_count: candidates,
    errors, blockers: [...blockers], file_checks_performed: false,
    prepared_tasks: errors.length ? [] : prepared,
  };
}
