const $ = (id) => document.getElementById(id);
let runId = '';
let cursor = '';
let nextCursor = null;
let attemptCursor = '';
let attemptNext = null;
let refreshTimer = null;
let busy = false;
let production = false;
let singleView = null;
let singleSources = [];
const states = { review_pending: '待审核', approved: '已通过', rejected: '已淘汰', deferred: '待定', redo_requested: '标记重做', revoked: '已撤销' };
function note(text) { $('notice').textContent = text; }
function element(tag, text, className) { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; }
function id() {
  const value = $('run').value.trim() || runId;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value)) throw new Error('请填写有效运行 ID');
  return value;
}
async function api(path, data) {
  const response = await fetch(path, data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Image-Workflow': 'local-v1' }, body: JSON.stringify(data) });
  const body = await response.json(); if (!response.ok) throw new Error(body.error ?? `HTTP_${response.status}`); return body;
}
async function action(fn) {
  if (busy) return;
  busy = true; document.querySelectorAll('button').forEach((button) => { button.disabled = true; });
  try { await fn(); } catch (error) { note(`未完成：${error.message}`); }
  finally { busy = false; document.querySelectorAll('button').forEach((button) => { button.disabled = false; }); $('next').disabled = !nextCursor; $('attempt-next').disabled = !attemptNext; $('review-next').disabled = !reviewNext; $('start').disabled = production; }
}
function renderStatus(result) {
  production = result.stats?.mode === 'production';
  document.body.classList.toggle('production-run', production);
  $('mode-note').textContent = production
    ? '真实模型输出 · 仅可追溯，训练用途未授权 · 结果不会自动放行。'
    : '这里的图片是预制几何测试夹具，不是模型输出。提交/预算计数均为模拟量，结果不可用于训练。';
  $('tasks').textContent = result.stats.tasks; $('submitted').textContent = result.stats.requestCount; $('stored').textContent = result.stats.stored; $('unknown').textContent = result.stats.unknown;
  $('start').disabled = production;
  $('log').textContent = JSON.stringify(result, null, 2);
  $('exports').replaceChildren();
  for (const item of result.exports ?? []) {
    const node = element('div', undefined, 'export-card'); node.append(element('strong', item.export_id), element('p', `${item.state} · ${item.count} 条 · 不可训练`));
    if (item.state !== 'revoked') for (const [kind, label] of [['verify', '校验当前有效性'], ...(item.state !== 'completed' ? [['recover', '恢复冻结导出']] : [])]) {
      const button = element('button', label, 'secondary'); button.addEventListener('click', () => action(async () => { const checked = await api(`/api/pilot/runs/${id()}/exports/${item.export_id}/${kind}`, {}); await refresh({ images: false }); note(`${label}完成：${checked.count} 条，${production ? '真实候选' : '模拟数据'}，不可训练。`); })); node.append(button);
    }
    $('exports').append(node);
  }
}
async function refresh({ images = true } = {}) {
  runId = id(); const result = await api(`/api/pilot/runs/${runId}`); renderStatus(result);
  try { localStorage.setItem('local-pilot-run', runId); } catch {}
  if (images) { await loadArtifacts(); await loadAttempts(); }
  return result;
}
async function poll() {
  if (busy || !runId) { refreshTimer = setTimeout(poll, 1500); return; }
  try {
    const result = await refresh({ images: false });
    if (result.active) refreshTimer = setTimeout(poll, 1500);
    else { await loadArtifacts(); await loadAttempts(); note(result.last_error ? `执行中断：${result.last_error}` : production ? '真实单任务已停止，请核对阶段状态并逐图审核。' : '模拟批次已停止，可逐图审核；未调用真实 API。'); }
  } catch (error) { note(`自动刷新已停止：${error.message}`); }
}
async function loadArtifacts() {
  const query = new URLSearchParams({ limit: '12', cursor, status: $('filter').value });
  const page = await api(`/api/pilot/runs/${id()}/artifacts?${query}`);
  $('artifacts').replaceChildren();
  if (!page.items.length) $('artifacts').append(element('p', '本页没有结果。', 'empty'));
  for (const artifact of page.items) $('artifacts').append(card(artifact));
  nextCursor = page.nextCursor; $('next').disabled = !nextCursor;
  $('page-label').textContent = `${page.items.length} 张 / 页 · ${nextCursor ? '还有下一页' : '末页'}`;
}
function compareBlock({ source, target, title, instruction = '', ai = '' }) {
  const block = element('div', undefined, 'compare');
  for (const [url, label, view] of [[source, '原图', 'source'], [target, '结果', 'target']]) {
    const figure = element('figure');
    if (url) {
      const button = element('button', undefined, 'image-thumb'); button.type = 'button'; button.setAttribute('aria-label', `对比 ${title} ${label}`);
      const image = element('img'); image.src = url; image.alt = `${title} ${label}`; image.loading = 'lazy'; button.append(image);
      button.addEventListener('click', () => openCompare({ source, target, title, instruction, ai, view, trigger: button })); figure.append(button);
    } else figure.append(element('p', '暂无结果', 'empty'));
    figure.append(element('figcaption', `${label} · 点击对比`)); block.append(figure);
  }
  return block;
}
function card(row) {
  const card = element('article', undefined, 'artifact'); card.append(element('h3', `${row.task_id} · 尝试 ${row.attempt_no}`));
  const base = `/api/pilot/runs/${id()}/artifacts/${row.artifact_id}`;
  const compare = compareBlock({ source: `${base}/source`, target: `${base}/target`, title: row.task_id, instruction: row.instruction, ai: row.ai_review?.result?.notes ?? '' });
  card.append(compare, element('span', `${states[row.status] ?? row.status} · rev ${row.revision}`, 'state-badge'));
  card.append(element('p', row.instruction ?? '预制测试夹具，未执行真实编辑指令。'));
  if (production && row.ai_review) { const review = row.ai_review; card.append(element('p', `AI 辅助审核：${review.state} · ${review.result?.verdict ?? '尚无建议'} · ${review.result?.reason_code ?? ''} · ${review.result?.defect_visibility ?? ''}`)); }
  if (production && row.ai_review && row.ai_review.state !== 'reviewed') card.append(element('p', '配对审核尚未完成；人工通过入口将在有效审核记录就绪后允许。'));
  if (row.superseded) { card.append(element('p', '历史候选已被新尝试取代，仅保留追溯，不可重新通过。')); return card; }
  const reason = element('textarea'); reason.placeholder = '填写决定理由（必填）'; reason.setAttribute('aria-label', `${row.task_id} 审核理由`);
  const controls = element('div', undefined, 'actions');
  const decisions = ['review_pending', 'revoked'].includes(row.status) ? [['approve', '通过'], ['reject', '淘汰'], ['redo', '标记重做']] : [['revoke', '撤销决定'], ...(row.status !== 'redo_requested' ? [['redo', '标记重做']] : [])];
  {
    card.append(reason);
    for (const [decision, label] of decisions) {
      const button = element('button', label, decision === 'approve' ? '' : 'secondary');
      button.addEventListener('click', () => action(async () => {
        if (!reason.value.trim()) throw new Error('审核理由必填');
        await api(`/api/pilot/runs/${id()}/reviews`, { artifactId: row.artifact_id, revision: row.revision, decision, actor: 'local-owner', reason: reason.value.trim(), operationId: crypto.randomUUID() });
        await refresh(); note(`已记录${label}；结果仍未获训练用途授权。`);
      })); controls.append(button);
    }
    card.append(controls);
  }
  if (row.status === 'redo_requested') addRedo(card, row.task_id, row.instruction);
  return card;
}
function inputArea(parent, label, value = '') { const input = element('textarea'); input.placeholder = label; input.setAttribute('aria-label', label); input.value = value; parent.append(input); return input; }
function addRedo(parent, taskId, priorInstruction) {
  if (production) { parent.append(element('p', '真实重做须使用新运行 ID 冻结新指令，再单独批准；旧结果、审核和额度保留。')); return; }
  const instruction = inputArea(parent, `${taskId} 新尝试指令`, priorInstruction); const reason = inputArea(parent, `${taskId} 重做理由`);
  const button = element('button', '创建新尝试（不自动启动）', 'secondary');
  button.addEventListener('click', () => action(async () => {
    if (!instruction.value.trim() || !reason.value.trim()) throw new Error('新指令与重做理由必填');
    const next = await api(`/api/pilot/runs/${id()}/redo`, { taskId, instruction: instruction.value.trim(), reason: reason.value.trim(), actor: 'local-owner', operationId: crypto.randomUUID() });
    await refresh(); note(`已创建第 ${next.attempt_no} 次尝试；点击启动执行，仍受原模拟上限约束。`);
  })); parent.append(button);
}
async function loadAttempts() {
  const query = new URLSearchParams({ state: $('attempt-filter').value, cursor: attemptCursor, limit: '12' }); const page = await api(`/api/pilot/runs/${id()}/attempts?${query}`);
  $('attempts').replaceChildren(); if (!page.items.length) $('attempts').append(element('p', '本页没有尝试。', 'empty'));
  for (const row of page.items) {
    const panel = element('article', undefined, 'artifact'); panel.append(element('h3', `${row.task_id} · 尝试 ${row.attempt_no}`), element('p', `${row.state} · 预留 ${row.reserved_micros} · ${row.error ?? ''}`));
    if (row.state === 'unknown' && !production) {
      const evidence = inputArea(panel, `${row.attempt_id} 证据引用（不要填密钥）`); const reason = inputArea(panel, `${row.attempt_id} 核实理由`);
      for (const [conclusion, label] of [['unknown', '仍未知'], ['not_accepted', '证据确认未受理'], ['accepted', '证据确认本地夹具已受理']]) {
        const button = element('button', label, 'secondary'); button.addEventListener('click', () => action(async () => {
          if (!evidence.value.trim() || !reason.value.trim()) throw new Error('证据引用与核实理由必填');
          await api(`/api/pilot/runs/${id()}/reconcile`, { attemptId: row.attempt_id, expectedState: 'unknown', conclusion, actor: 'local-owner', reason: reason.value.trim(), evidenceRef: evidence.value.trim(), operationId: crypto.randomUUID(), ...(conclusion === 'accepted' ? { providerJob: { providerJobId: `fake-${row.attempt_id}`, attemptId: row.attempt_id, idempotencyKey: row.idempotencyKey, status: 'completed' } } : {}) });
          await refresh(); note(conclusion === 'accepted' ? '已恢复下载状态，点击启动续下载，不重新提交。' : '核实已追加到审计；未自动重新提交。');
        })); panel.append(button);
      }
    } else if (row.state === 'failed' && !row.reserved_micros) addRedo(panel, row.task_id, row.instruction);
    $('attempts').append(panel);
  }
  attemptNext = page.nextCursor; $('attempt-next').disabled = !attemptNext;
}
$('attempt-first').addEventListener('click', () => action(async () => { attemptCursor = ''; await loadAttempts(); }));
$('attempt-next').addEventListener('click', () => action(async () => { if (!attemptNext) return; attemptCursor = attemptNext; await loadAttempts(); }));
$('attempt-filter').addEventListener('change', () => action(async () => { attemptCursor = ''; await loadAttempts(); }));
$('count').addEventListener('change', () => { $('max-requests').value = Number($('count').value) * 2; });
$('create').addEventListener('click', () => action(async () => {
  runId = $('run').value.trim() || `pilot-${Date.now()}`;
  const result = await api('/api/pilot/runs', { run_id: runId, count: Number($('count').value), concurrency: Number($('concurrency').value), max_requests: Number($('max-requests').value) });
  $('run').value = runId; cursor = ''; renderStatus({ ...result, active: false }); await refresh(); note('已创建，点击“启动 / 续跑”执行夹具链路。');
}));
$('start').addEventListener('click', () => action(async () => { await api(`/api/pilot/runs/${id()}/start`, {}); await refresh({ images: false }); clearTimeout(refreshTimer); refreshTimer = setTimeout(poll, 500); note('批次已启动，仅本地模拟。'); }));
$('pause').addEventListener('click', () => action(async () => { await api(`/api/pilot/runs/${id()}/pause`, {}); await refresh({ images: false }); note('停止新提交；在途保存完成后暂停。'); }));
$('refresh').addEventListener('click', () => action(async () => { cursor = ''; const result = await refresh(); note('运行已载入。'); if (result.active) { clearTimeout(refreshTimer); refreshTimer = setTimeout(poll, 500); } }));
$('first').addEventListener('click', () => action(async () => { cursor = ''; await loadArtifacts(); }));
$('next').addEventListener('click', () => action(async () => { if (!nextCursor) return; cursor = nextCursor; await loadArtifacts(); }));
$('filter').addEventListener('change', () => action(async () => { cursor = ''; await loadArtifacts(); }));
$('export').addEventListener('click', () => action(async () => { const result = await api(`/api/pilot/runs/${id()}/export`, {}); await refresh({ images: false }); note(`已导出 ${result.count} 条${production ? '真实候选' : '夹具记录'}：runtime-data/pilot/${id()}/exports/${result.export_id}；不可用于训练。`); }));
function renderSingle(value) {
  singleView = value; $('single-log').textContent = JSON.stringify(value, null, 2); $('single-preview').replaceChildren();
  const c = value.contract; if (!c) return;
  $('single-preview').append(element('h3', `${c.source.category} · ${c.source.id}`), element('p', `集合：${c.collection} · 生图模型：${c.generation.model} · 视觉模型：${c.visionModel}`), element('p', c.instruction ?? '规划任务：选择变体后需另建候选并批准生图。'), element('p', `源摘要 ${c.source.sha256}；批准摘要 ${value.fingerprint}`));
  if (value.quota) $('single-preview').append(element('p', `累计请求预留 ${value.quota.cumulativeReserved}；基础上限 ${value.quota.baseLimit}；新操作剩余额度 ${value.quota.remainingForNewOperations}（历史操作限定扩额不可复用）`));
  $('single-preview').append(compareBlock({ source: `/api/pilot/runs/${id()}/single/source`, target: null, title: id(), instruction: c.instruction }));
}
async function refreshSingle() { const value = await api(`/api/pilot/runs/${id()}/single`); renderSingle(value); return value; }
$('single-sources').addEventListener('click', () => action(async () => {
  const result = await api('/api/pilot/single/sources'); singleSources = result.items; $('single-source').replaceChildren();
  for (const source of singleSources) { const option = element('option', `${source.category} · ${source.id}`); option.value = source.id; $('single-source').append(option); }
  note(`已载入 ${singleSources.length} 个已索引来源，仅本地读取。`);
}));
$('single-create').addEventListener('click', () => action(async () => {
  const source = singleSources.find((row) => row.id === $('single-source').value); if (!source) throw new Error('请先读取并选择原图');
  const value = $('run').value.trim() || `single-${Date.now()}`;
  const result = await api('/api/pilot/single', { runId: value, sourceId: source.id, category: source.category, instruction: $('single-instruction').value.trim(), collection: $('single-collection').value });
  $('run').value = value; runId = value; renderSingle(result); await refresh(); note('已冻结并预览；尚未发出外部请求。');
}));
$('single-status').addEventListener('click', () => action(refreshSingle));
$('single-resume').addEventListener('click', () => action(async () => { renderSingle(await api(`/api/pilot/runs/${id()}/single/resume`, {})); note('已解除暂停，未执行任何阶段。'); }));
$('single-approve').addEventListener('click', () => action(async () => {
  if (!singleView || singleView.run_id !== id()) throw new Error('请先预览当前单任务');
  if (!$('single-upload').checked || !$('single-reason').value.trim()) throw new Error('请确认上传范围并填写批准理由');
  const name = $('single-stage').value; const prior = singleView.approvals.find((row) => row.stage === name);
  await api(`/api/pilot/runs/${id()}/single/approve`, { stage: name, fingerprint: singleView.fingerprint, actor: 'local-owner', reason: prior?.reason ?? $('single-reason').value.trim(), operationId: prior?.operationId ?? crypto.randomUUID(), confirmUpload: true });
  await refreshSingle(); note('仅批准当前摘要与所选阶段；尚未执行。');
}));
$('single-execute').addEventListener('click', () => action(async () => {
  note('正在执行或恢复已批准阶段；结果未知时不会自动重新提交。');
  await api(`/api/pilot/runs/${id()}/single/execute`, { stage: $('single-stage').value }); await refreshSingle(); await refresh(); note('阶段已结束，请核对状态；结果仍需逐图人工决定。');
}));
$('single-select').addEventListener('click', () => action(async () => {
  const child = $('single-child').value.trim(); const result = await api(`/api/pilot/runs/${id()}/single/variant`, { runId: child, variantIndex: Number($('single-variant').value) });
  $('run').value = child; runId = child; renderSingle(result); await refresh(); note('已冻结所选变体；生图需要单独批准，不自动执行。');
}));
function p5Card(row) {
  const card = element('article', undefined, 'artifact');
  card.append(element('h3', `${row.category} · ${row.entry}`), element('p', `运行 ID：${row.run_id}`));
  const compare = compareBlock({ source: row.source_url, target: row.target_url, title: row.run_id, instruction: row.instruction, ai: `${row.ai?.verdict ?? ''} · ${row.ai?.reason_code ?? ''} · ${row.ai?.notes ?? ''}` });
  card.append(compare);
  const instruction = element('details'); instruction.append(element('summary', '实际指令'), element('p', row.instruction ?? '（无）')); card.append(instruction);
  card.append(element('p', row.ai ? `AI 建议：${row.ai.verdict ?? '?'} · ${row.ai.reason_code ?? ''}${row.ai.notes ? ` · ${row.ai.notes}` : ''}` : 'AI 审核：未完成或不可用'));
  card.append(element('span', `${row.status} · rev ${row.revision ?? '—'} · ${row.reviewed ? 'AI已审' : 'AI未审'}`, 'state-badge'));
  if (['review_pending', 'revoked'].includes(row.status) && row.reviewed) {
    const reason = element('textarea'); reason.placeholder = '填写决定理由（必填）'; reason.setAttribute('aria-label', `${row.run_id} 审核理由`);
    const actions = element('div', undefined, 'actions');
    for (const [decision, label] of [['approve', '通过'], ['reject', '淘汰'], ['defer', '待定']]) {
      const button = element('button', label, decision === 'approve' ? '' : 'secondary');
      button.addEventListener('click', () => action(async () => {
        if (!reason.value.trim()) throw new Error('审核理由必填');
        await api(`/api/pilot/runs/${row.run_id}/reviews`, { artifactId: row.artifact_id, revision: row.revision, decision, actor: 'local-owner', reason: reason.value.trim(), operationId: crypto.randomUUID() });
        await loadP5Batch(); note(`已记录${label}：${row.run_id}`);
      }));
      actions.append(button);
    }
    card.append(reason, actions);
  } else if (['approved', 'rejected', 'deferred'].includes(row.status)) {
    const reason = element('textarea'); reason.placeholder = '撤销理由（必填）'; reason.setAttribute('aria-label', `${row.run_id} 撤销理由`);
    const actions = element('div', undefined, 'actions');
    const revoke = element('button', '撤销决定', 'secondary');
    revoke.addEventListener('click', () => action(async () => {
      if (!reason.value.trim()) throw new Error('撤销理由必填');
      await api(`/api/pilot/runs/${row.run_id}/reviews`, { artifactId: row.artifact_id, revision: row.revision, decision: 'revoke', actor: 'local-owner', reason: reason.value.trim(), operationId: crypto.randomUUID() });
      await loadP5Batch(); note(`已撤销 ${row.run_id}，请重新决定。`);
    }));
    actions.append(revoke);
    card.append(reason, actions);
    if (row.status === 'approved') {
      const button = element('button', '导出本运行通过项', 'secondary');
      button.addEventListener('click', () => action(async () => { const result = await api(`/api/pilot/runs/${row.run_id}/export`, {}); note(`已导出 ${row.run_id}：${result.export_id}`); await loadP5Batch(); }));
      card.append(button);
    }
  }
  return card;
}
let reviewCursor = ''; let reviewNext = null;
async function loadP5Batch() {
  const generic = $('review-scope').value === 'batch';
  const data = await api(generic ? `/api/pilot/batches/${batchId()}/artifacts?limit=12&cursor=${encodeURIComponent(reviewCursor)}&status=${encodeURIComponent($('p5-filter').value)}&category=${encodeURIComponent($('review-category').value)}` : '/api/pilot/p5/batch');
  const root = $('p5-batch'); root.replaceChildren();
  const rows = generic ? data.items : data.entries.filter((row) => !$('p5-filter').value || row.status === $('p5-filter').value);
  for (const row of rows) root.append(p5Card(row));
  if (!rows.length) root.append(element('p', '当前范围没有候选。', 'empty'));
  const all = data.entries ?? [];
  const summary = generic ? `${data.total} 个候选位置 · 当前页 ${rows.length} 张 · 点“刷新总览”查看逐类进度` : `共 ${all.length} 张 · 待审 ${all.filter((r) => r.status === 'review_pending').length} · 通过 ${all.filter((r) => r.status === 'approved').length} · 淘汰 ${all.filter((r) => r.status === 'rejected').length} · 待定 ${all.filter((r) => r.status === 'deferred').length}`;
  $('review-counts').textContent = summary; reviewNext = data.nextCursor ?? null; $('review-next').disabled = !reviewNext;
  note(`${generic ? '冻结批次' : 'P5'}：${summary}。点击缩略图可在当前页对比。`);
}
$('p5-load').addEventListener('click', () => action(async () => { reviewCursor = ''; await loadP5Batch(); }));
try { const saved = localStorage.getItem('local-pilot-run'); if (saved) $('run').value = saved; } catch {}


const viewHints = { prepare: '新任务先冻结与预览；批准不会直接执行。', execute: 'n8n 逐步推进；宿主 worker 持有凭据，状态查询不收费。', review: '审核已有结果请直接载入 P5，无需新建任务。', deliver: '仅导出人工通过项；有效包自动复用，不新增模型调用。', advanced: '模拟工具只处理几何夹具，与真实批量隔离。' };
const viewNames = { prepare: '批次准备', execute: '工作流执行', review: '人工审核', deliver: '导出与报告', advanced: '高级 / 模拟工具' };
function showView(name) {
  if (!viewNames[name]) return;
  document.querySelectorAll('[data-panel]').forEach((panel) => { panel.hidden = panel.dataset.panel !== name; });
  document.querySelectorAll('[data-view]').forEach((button) => { const active = button.dataset.view === name; button.classList.toggle('is-active', active); if (active) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current'); });
  $('view-title').textContent = viewNames[name]; $('mode-note').textContent = viewHints[name]; note(viewHints[name]);
}
document.querySelectorAll('[data-view],[data-go]').forEach((button) => button.addEventListener('click', () => showView(button.dataset.view ?? button.dataset.go)));
let compareState = null;
function openCompare(value) {
  if (!value.source && !value.target) return;
  compareState = { ...value, zoom: 1, x: 0, y: 0, drag: null, native: false };
  $('image-title').textContent = '原图 / 结果对比'; $('image-subtitle').textContent = value.title;
  $('image-instruction').textContent = value.instruction ?? '尚未冻结实际指令。'; $('image-ai').textContent = value.ai || '尚无 AI 建议；图片不会自动获得人工批准。';
  $('image-source-img').src = value.source ?? value.target; $('image-target-img').src = value.target ?? value.source;
  $('image-target').disabled = !value.target; $('image-both').disabled = !value.target;
  $('image-dialog').showModal(); $('image-dialog').scrollTop = 0; compareMode(value.view === 'target' && value.target ? 'target' : 'source'); $('image-close').focus();
}
function compareMode(view) {
  if (!compareState) return;
  compareState.view = view; $('image-source-figure').hidden = view === 'target'; $('image-target-figure').hidden = view === 'source';
  for (const name of ['source', 'target', 'both']) $('image-' + name).setAttribute('aria-pressed', String(name === view));
  updateCompare();
}
function updateCompare() {
  if (!compareState) return;
  const { zoom, x, y } = compareState;
  $('image-canvas').style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
  $('image-scale').textContent = `${Math.round(zoom * 100)}%`;
}
function zoomCompare(factor) { if (!compareState) return; compareState.zoom = Math.max(.25, Math.min(8, compareState.zoom * factor)); updateCompare(); }
for (const view of ['source', 'target', 'both']) $('image-' + view).addEventListener('click', () => compareMode(view));
$('image-close').addEventListener('click', () => $('image-dialog').close());
$('image-dialog').addEventListener('close', () => { const target = compareState?.trigger; compareState = null; target?.focus(); });
$('image-in').addEventListener('click', () => zoomCompare(1.25)); $('image-out').addEventListener('click', () => zoomCompare(.8));
$('image-fit').addEventListener('click', () => { if (compareState) { compareState.zoom = 1; compareState.x = 0; compareState.y = 0; updateCompare(); } });
$('image-native').addEventListener('click', () => { if (!compareState) return; const image = compareState.view === 'target' ? $('image-target-img') : $('image-source-img'); if (image.clientWidth) compareState.zoom = Math.max(.25, Math.min(8, image.naturalWidth / image.clientWidth)); updateCompare(); });
$('image-reset').addEventListener('click', () => { if (compareState) { compareState.x = 0; compareState.y = 0; updateCompare(); } });
$('image-dialog').addEventListener('keydown', (event) => { if (event.target.matches('input,textarea')) return; const map = { '1': 'source', '2': 'target', '3': 'both' }; if (map[event.key] && (event.key === '1' || compareState?.target)) { event.preventDefault(); compareMode(map[event.key]); } });
$('image-viewport').addEventListener('pointerdown', (event) => { if (!compareState) return; compareState.drag = { x: event.clientX, y: event.clientY, startX: compareState.x, startY: compareState.y }; event.currentTarget.setPointerCapture(event.pointerId); event.currentTarget.classList.add('dragging'); });
$('image-viewport').addEventListener('pointermove', (event) => { const drag = compareState?.drag; if (!drag) return; compareState.x = drag.startX + event.clientX - drag.x; compareState.y = drag.startY + event.clientY - drag.y; updateCompare(); });
for (const type of ['pointerup', 'pointercancel']) $('image-viewport').addEventListener(type, () => { if (compareState) compareState.drag = null; $('image-viewport').classList.remove('dragging'); });
$('image-viewport').addEventListener('wheel', (event) => { event.preventDefault(); zoomCompare(event.deltaY < 0 ? 1.12 : 1 / 1.12); }, { passive: false });
$('review-next').addEventListener('click', () => action(async () => { if (reviewNext) { reviewCursor = reviewNext; await loadP5Batch(); } }));
$('review-first').addEventListener('click', () => action(async () => { reviewCursor = ''; await loadP5Batch(); }));
$('p5-filter').addEventListener('change', () => action(async () => { reviewCursor = ''; await loadP5Batch(); }));
let batchView = null;
function batchId() { const value = $('batch-id').value.trim(); if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value)) throw Error('请先在执行页填写有效批次 ID'); return value; }
function renderBatch(value) {
  const budgetText = value.budgets ? Object.entries(value.budgets).map(([stage, budget]) => `${stage} ${budget.base}+${budget.headroom}=${budget.cap}（已用 ${budget.reserved}）`).join(' · ') : '';
  batchView = value; $('batch-preview').textContent = `清单摘要 ${value.fingerprint} · ${value.candidates} 张候选 · ${value.steps} 个阶段${budgetText ? ` · ${budgetText}` : ''} · ${value.approved ? '已批准' : '未批准'}`;
  $('batch-state').textContent = `${value.state} · 完成阶段 ${value.completedSteps}/${value.steps} · 当前 ${value.current?.stage ?? '无'} · ${value.current?.runId ?? ''}`;
  $('batch-log').textContent = JSON.stringify(value, null, 2); $('batch-events').replaceChildren();
  for (const event of value.events ?? []) { const row = element('div', undefined, 'event-row'); row.append(element('time', new Date(event.at).toLocaleString()), element('span', `${event.kind} · ${event.stepId ?? ''} ${event.code ?? ''}`)); $('batch-events').append(row); }
}
async function refreshBatch() { renderBatch(await api(`/api/pilot/batches/${batchId()}`)); }
$('batch-load').addEventListener('click', () => action(async () => { const id = batchId(); await api('/api/pilot/batches', { batchId: id }); renderBatch(await api(`/api/pilot/batches/${id}/preflight`)); }));
$('batch-status').addEventListener('click', () => action(refreshBatch));
$('batch-approve').addEventListener('click', () => action(async () => { if (!batchView || batchView.batchId !== batchId()) throw Error('请先载入清单'); if (!$('batch-upload').checked || !$('batch-reason').value.trim()) throw Error('请确认上传范围并填写理由'); await api(`/api/pilot/batches/${batchId()}/approve`, { fingerprint: batchView.fingerprint, actor: 'local-owner', reason: $('batch-reason').value.trim(), confirmUpload: true, operationId: `approve-${batchView.fingerprint.slice(0, 32)}` }); await refreshBatch(); note('已批准本清单；请在 n8n 手动执行工作流。'); }));
for (const actionName of ['pause', 'resume']) $('batch-' + actionName).addEventListener('click', () => action(async () => { await api(`/api/pilot/batches/${batchId()}/${actionName}`, { fingerprint: batchView?.fingerprint ?? '' }); await refreshBatch(); }));
$('batch-export').addEventListener('click', () => action(async () => { const result = await api(`/api/pilot/batches/${batchId()}/export`, {}); $('batch-export-log').textContent = JSON.stringify(result, null, 2); note('当前批次通过项已导出或复用；未审核与淘汰项不会导出。'); }));
$('p5-export').addEventListener('click', () => action(async () => { const result = await api('/api/pilot/p5/export', {}); $('batch-export-log').textContent = JSON.stringify(result, null, 2); note('P5 通过项导出已完成；有效包已复用。'); }));

function fnv(text) { let h = 0x811c9dc5; for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(16).padStart(8, '0'); }
const material = { scanId: '', cursor: '', options: null, categories: [], counts: {} };
function budgetOf(base) { const headroom = Math.ceil(base * .1); return { base, headroom, cap: base + headroom }; }
function materialSummary(page) {
  const per = material.categories.map((category) => `${category} ${page.groupCounts[category] ?? 0} 组/${page.counts[category] ?? 0} 张`).filter((row) => !row.includes(' 0 组/0 张')).join(' · ');
  $('m-summary').textContent = `目录项 ${page.directoryItems} · 原图组 ${page.families}（可用 ${page.availableFamilies}） · 可用类别项 ${page.availableGroups} · 已选类别项 ${page.selectedGroups} · 计划候选 ${page.selectedCandidates}（每项 ${page.variantsPerSource} 个变体；同一照片可跨类别各算一项）${per ? ` · ${per}` : ''}`;
  const stages = [['规划', page.selectedGroups], ['生图', page.selectedCandidates], ['AI 审核', page.selectedCandidates]];
  const root = $('m-budgets'); if (!root) return; root.replaceChildren();
  for (const [label, base] of stages) { const budget = budgetOf(base); const box = element('div', undefined, 'budget-box'); box.append(element('span', label), element('strong', `${budget.base} + ${budget.headroom} = ${budget.cap}`), element('small', '基础 + 10% 余量 = 上限')); root.append(box); }
}
async function materialPageData() {
  const query = new URLSearchParams({ limit: $('m-limit').value, cursor: material.cursor, category: $('m-filter').value });
  return api(`/api/pilot/materials/${material.scanId}?${query}`);
}
function materialCard(item) {
  const card = element('article', undefined, 'artifact material-card');
  card.append(element('h3', `${item.category} · ${item.name}`));
  card.append(compareBlock({ source: item.imageUrl, target: null, title: `${item.category} ${item.name}` }));
  card.append(element('p', `${item.filesInGroup} 个同类别文件 · 组 ${item.groupId.slice(0, 24)}…${item.priorPhases?.length ? ` · 曾用于 ${item.priorPhases.join('/')}` : ''}${item.blocked ? ' · 该校准组不可再选' : ''}`, 'muted'));
  const toolbar = element('div', undefined, 'toolbar'); toolbar.append(element('strong', item.category));
  const selected = element('input'); selected.type = 'checkbox'; selected.checked = Boolean(item.decision?.selected); selected.disabled = item.blocked || !item.sourceId;
  const selectedLabel = element('label', '选择'); selectedLabel.prepend(selected);
  const status = element('span', item.decision?.selected ? '已选' : '未选', 'state-badge');
  const submit = async () => {
    const value = { groupId: item.groupId, sourceId: item.sourceId, category: item.category, variants: item.plannedVariants ?? 4, selected: selected.checked, operationId: `mat-${fnv(`${item.groupId}|${item.category}|${selected.checked}`)}` };
    await api(`/api/pilot/materials/${material.scanId}/decisions`, value);
    status.textContent = selected.checked ? '已选 · 4 个变体' : '未选';
    materialSummary(await materialPageData());
  };
  selected.addEventListener('change', () => action(submit));
  toolbar.append(selectedLabel); card.append(toolbar, status);
  return card;
}
async function loadMaterialPage() {
  const page = await materialPageData();
  $('m-next').disabled = !page.nextCursor; material.counts = page.counts;
  $('m-page').textContent = page.total ? `第 ${Number(material.cursor || 0) + 1}–${Number(material.cursor || 0) + page.items.length} 组 / 共 ${page.total} 组` : '没有可显示的组';
  materialSummary(page); const root = $('m-groups'); root.replaceChildren();
  if (!page.items.length) root.append(element('p', '没有可显示的组；请检查目录或类别筛选。', 'empty'));
  for (const item of page.items) root.append(materialCard(item));
  return page;
}
async function loadPrepareOptions() {
  const value = await api('/api/pilot/preparation/options'); material.options = value; material.categories = value.categories;
  $('m-source').replaceChildren(...value.sources.map((source) => { const option = element('option', `${source.label} · ${source.path}`); option.value = source.id; return option; }));
  $('m-archive').replaceChildren(...value.archives.map((item) => { const option = element('option', `${item.label} · ${item.path}`); option.value = item.id; return option; }));
  const allFilter = element('option', '全部'); allFilter.value = ''; $('m-filter').replaceChildren(allFilter);
  for (const category of value.categories) { const option = element('option', category); option.value = category; $('m-filter').append(option); }
  const source = value.sources[0];
  $('m-checks').textContent = `宿主 Windows：${value.hostWindows ? '是' : '否（worker 必须在 Windows 宿主运行）'} · 图像凭据：${value.credentials.image ? '已配置' : '未配置'} · 视觉凭据：${value.credentials.vision ? '已配置' : '未配置'}${source ? ` · 素材目录：${source.available ? '可读' : '不可读或未连接'}` : ''}`;
  note(`可选类别：${value.categories.join('、')}；每张选中原图固定生成 4 个有差异的变体，计划候选数 = 原图数 × 4。`);
  return value;
}
$('m-options').addEventListener('click', () => action(async () => { await loadPrepareOptions(); note('目录选项已刷新；未扫描、未调用模型。'); }));
$('m-scan').addEventListener('click', () => action(async () => {
  if (!$('m-confirm').checked) throw new Error('请先确认只读扫描该目录');
  const result = await api('/api/pilot/materials/scan', { locationId: $('m-source').value, confirmReadOnly: true });
  material.scanId = result.scanId; material.cursor = '';
  try { localStorage.setItem('local-pilot-scan', result.scanId); } catch {}
  await loadMaterialPage();
  note(`扫描完成：${result.directoryItems} 个 PNG、${result.groups} 个原图组；尚未选择、未冻结、未调用模型。`);
}));
$('m-first').addEventListener('click', () => action(async () => { material.cursor = ''; await loadMaterialPage(); }));
$('m-next').addEventListener('click', () => action(async () => { const page = await materialPageData(); if (!page.nextCursor) return; material.cursor = page.nextCursor; await loadMaterialPage(); }));
$('m-filter').addEventListener('change', () => action(async () => { material.cursor = ''; await loadMaterialPage(); }));
$('m-select-all').addEventListener('click', () => action(async () => {
  if (!material.scanId) throw new Error('请先扫描素材目录');
  const category = $('m-filter').value; const items = []; let cursor = '';
  do {
    const page = await api(`/api/pilot/materials/${material.scanId}?limit=50&cursor=${encodeURIComponent(cursor)}&category=${encodeURIComponent(category)}`);
    items.push(...page.items); cursor = page.nextCursor ?? '';
  } while (cursor);
  const selectable = items.filter((item) => !item.blocked && item.sourceId);
  if (!selectable.length) throw new Error('当前范围没有可选项');
  const selected = !selectable.every((item) => item.decision?.selected);
  for (const item of selectable) await api(`/api/pilot/materials/${material.scanId}/decisions`, { groupId: item.groupId, sourceId: item.sourceId, category: item.category, variants: item.plannedVariants ?? 4, selected, operationId: `mat-${crypto.randomUUID()}` });
  material.cursor = ''; await loadMaterialPage();
  note(selected ? `已全选当前范围 ${selectable.length} 项；切类别不会清空已选。` : `已取消当前范围 ${selectable.length} 项。`);
}));
$('m-limit').addEventListener('change', () => action(async () => { material.cursor = ''; await loadMaterialPage(); }));
$('m-freeze').addEventListener('click', () => action(async () => {
  if (!material.scanId) throw new Error('请先扫描素材目录');
  if (!$('m-budget').checked || !$('m-destination').checked) throw new Error('请确认三阶段预算与 G 盘归档根');
  const id = $('m-batch').value.trim(); if (!id) throw new Error('请填写批次 ID');
  const value = await api(`/api/pilot/materials/${material.scanId}/freeze`, { batchId: id, archiveLocationId: $('m-archive').value, confirmDestination: true, budgetsConfirmed: true });
  $('m-freeze-result').textContent = `已冻结 ${value.candidates} 张候选 · ${value.steps} 个阶段 · 摘要 ${value.fingerprint} · 未批准、未执行。批次 ID 已填入执行页。`;
  $('batch-id').value = value.batchId; renderBatch(value);
  note('清单已冻结，但尚未批准、未入队，也没有发出任何请求。');
}));
async function batchReviewSummary() {
  const report = await api(`/api/pilot/batches/${batchId()}/report`);
  $('review-counts').textContent = `共 ${report.total} · 已生成 ${report.generated} · 未完成 ${report.total - report.generated} · 待审 ${report.human.pending} · 待定 ${report.human.deferred} · 通过 ${report.human.approved} · 淘汰 ${report.human.rejected} · 生图未知 ${report.unknown} · 审核未知 ${report.reviewUnknown}`;
  return report;
}
$('review-scope').addEventListener('change', () => action(async () => {
  const allReviewCategories = element('option', '全部类别'); allReviewCategories.value = ''; $('review-category').replaceChildren(allReviewCategories);
  if ($('review-scope').value !== 'batch') return;
  try { const status = await api(`/api/pilot/batches/${batchId()}`); for (const category of status.categories ?? []) { const option = element('option', category); option.value = category; $('review-category').append(option); } } catch (error) { note(error.message); }
}));
$('review-category').addEventListener('change', () => action(async () => { reviewCursor = ''; await loadP5Batch(); }));
$('p5-refresh').addEventListener('click', () => action(async () => { await loadP5Batch(); if ($('review-scope').value === 'batch') await batchReviewSummary(); }));
let lastDelivery = null;
try { lastDelivery = JSON.parse(localStorage.getItem('local-pilot-delivery') || 'null'); } catch { lastDelivery = null; }
function renderedReport(report) {
  const per = Object.entries(report.categories).map(([name, category]) => `${name}：候选 ${category.candidates} · 生成 ${category.generated} · 通过 ${category.approved} · 淘汰 ${category.rejected} · 待定 ${category.deferred} · 待审 ${category.pending}${category.approvalRate === null ? '' : ` · 通过率 ${(category.approvalRate * 100).toFixed(1)}%（仅报告）`}`).join('\n');
  const budgets = report.budgets ? Object.entries(report.budgets).map(([stage, budget]) => `${stage} ${budget.reserved}/${budget.cap}（基础 ${budget.base} + 余量 ${budget.headroom}）`).join(' · ') : '无三阶段预算记录';
  return [`批次 ${report.batchId} · ${report.phase}`, `候选 ${report.total} · 已生成 ${report.generated} · 失败 ${report.failed} · 生图未知 ${report.unknown} · 审核未知 ${report.reviewUnknown}`, `三阶段用量：${budgets}`, `AI 建议：通过 ${report.ai.pass} / 淘汰 ${report.ai.fail} / 不确定 ${report.ai.uncertain} / 缺失 ${report.ai.missing}`, `人工决定：通过 ${report.human.approved} · 淘汰 ${report.human.rejected} · 待定 ${report.human.deferred} · 待审 ${report.human.pending}`, per, `AI 与人审分歧 ${report.disagreements.length} 条 · AI 不确定但人审已决 ${report.uncertainDecisions.length} 条`, `审核耗时：均值 ${report.reviewTiming.averageMs ?? '—'} ms · P95 ${report.reviewTiming.p95Ms ?? '—'} ms`, `请求证据：生图 ${report.requestEvidence.generationImported} · 视觉完成 ${report.requestEvidence.visionCompleted} · 视觉未知 ${report.requestEvidence.visionUnknown} · 显式审核重试 ${report.requestEvidence.explicitReviewRetries}`, `金额：未对账，需中转站账单`, `P6 不自动放行 P7${report.quality.blockers.length ? ` · 当前阻断 ${report.quality.blockers.join(', ')}` : ''}`].join('\n');
}
async function archiveLocationId() {
  const id = batchId();
  if (!batchView || batchView.batchId !== id) batchView = await api(`/api/pilot/batches/${id}`);
  const locationId = batchView.acceptance?.archiveLocationId;
  if (!locationId) throw new Error('该批次冻结时未确认归档根，不能归档');
  return locationId;
}
$('batch-report').addEventListener('click', () => action(async () => {
  const report = await api(`/api/pilot/batches/${batchId()}/report`);
  $('batch-report-log').textContent = renderedReport(report);
  note('汇总已生成；金额仍须用账单核对，AI 建议不等于人工决定。');
}));
$('batch-archive').addEventListener('click', () => action(async () => {
  if (!$('archive-confirm').checked) throw new Error('请先确认归档范围与 G 盘归档根');
  const id = batchId(); const locationId = await archiveLocationId();
  const result = await api(`/api/pilot/batches/${id}/archive`, { locationId, confirmDestination: true });
  $('batch-report-log').textContent = `已归档 ${result.count} 个候选（生成 ${result.generated} · 失败 ${result.failed}）\n目录：${result.directory}\n清单：manifest.jsonl / 候选清单.csv\n完成标记：COMPLETE.json`;
  note(`全部候选已归档到 ${result.directory}；通过项交付需另点一次。`);
}));
$('batch-verify-archive').addEventListener('click', () => action(async () => {
  const result = await api(`/api/pilot/batches/${batchId()}/verify-archive`);
  $('batch-report-log').textContent = JSON.stringify(result, null, 2);
  note('归档数量、清单和图片哈希校验通过。');
}));
$('batch-deliver').addEventListener('click', () => action(async () => {
  if (!$('deliver-confirm').checked) throw new Error('请先确认交付范围');
  const id = batchId(); const locationId = await archiveLocationId();
  const result = await api(`/api/pilot/batches/${id}/deliver`, { locationId, confirmDestination: true });
  lastDelivery = result; try { localStorage.setItem('local-pilot-delivery', JSON.stringify(result)); } catch {}
  $('batch-report-log').textContent = `已交付 ${result.count} 张通过照片\n版本：${result.versionId}\n目录：${result.directory}\n校验：${result.verified ? '通过' : '未通过'}`;
  note(`通过项已复制到 ${result.directory}；淘汰、待审、待定不会写入。`);
}));
$('batch-verify-delivery').addEventListener('click', () => action(async () => {
  if (!lastDelivery?.versionId) throw new Error('尚无可校验的交付；请先完成一次交付');
  const result = await api(`/api/pilot/batches/${batchId()}/verify-delivery`, { versionId: lastDelivery.versionId });
  $('batch-report-log').textContent = JSON.stringify(result, null, 2);
  note('交付校验通过；照片仍不可用于训练。');
}));
(async () => {
  try {
    await loadPrepareOptions();
    const saved = localStorage.getItem('local-pilot-scan');
    if (saved) { material.scanId = saved; await loadMaterialPage(); note('已恢复上次只读扫描；未重新扫描、未调用模型。'); }
  } catch (error) { note(`准备页初始化：${error.message}`); }
})();
