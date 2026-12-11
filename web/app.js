const $ = (id) => document.getElementById(id);
let runId = '';
let busy = false;
const statusNames = { awaiting_approval: '等待生成前批准', queued: '已批准，待模拟', submitting: '提交中，需核实', submitted: '已提交', running: '模拟运行中', generated: '待恢复保存', unknown: '未知，禁止重发', review_pending: '待审核', approved: '审核通过', rejected: '已淘汰', cancelled: '已取消' };
function element(tag, text, className) { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; }
function notice(text) { $('notice').textContent = text; }
async function api(path, data) {
  const response = await fetch(path, data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Image-Workflow': 'local-v1' }, body: JSON.stringify(data) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? `HTTP_${response.status}`);
  return result;
}
function actor() { if (!$('actor').value.trim()) throw new Error('请填写操作者'); return $('actor').value.trim(); }
function id() { const value = runId || $('run-id').value.trim(); if (!value) throw new Error('请先创建或载入运行'); return value; }
function remember() { try { localStorage.setItem('image-workflow-run', runId); localStorage.setItem('image-workflow-actor', $('actor').value); } catch { /* storage disabled: keep session-only */ } }
function restore() {
  try {
    const savedRun = localStorage.getItem('image-workflow-run'); const savedActor = localStorage.getItem('image-workflow-actor');
    if (savedRun) { $('run-id').value = savedRun; runId = savedRun; }
    if (savedActor) $('actor').value = savedActor;
    if (savedRun) return savedRun;
  } catch { /* storage disabled */ }
  return '';
}
async function action(fn) {
  if (busy) return;
  busy = true; document.querySelectorAll('button').forEach((button) => { button.disabled = true; });
  try { await fn(); }
  catch (error) { notice(`操作未完成：${error.message}`); }
  finally { busy = false; document.querySelectorAll('button').forEach((button) => { button.disabled = false; }); }
}
async function refresh() { const data = await api(`/api/runs/${encodeURIComponent(id())}`); runId = data.run_id; $('run-id').value = runId; remember(); render(data); }
function button(text, fn, className = '') { const node = element('button', text, className); node.addEventListener('click', () => action(fn)); return node; }
function render(data) {
  const { snapshot, recovery } = data;
  $('task-count').textContent = snapshot.tasks.length;
  $('request-count').textContent = `${snapshot.usage.reserved_requests} / 3`;
  $('pending-count').textContent = snapshot.artifacts.filter((row) => row.status === 'review_pending').length;
  $('approved-count').textContent = snapshot.artifacts.filter((row) => row.status === 'approved').length;
  $('tasks').replaceChildren();
  for (const task of snapshot.tasks) {
    const attempt = snapshot.attempts.filter((row) => row.task_id === task.task_id).at(-1);
    const row = element('article', undefined, 'task');
    const identity = element('div'); identity.append(element('strong', task.task_id), element('br'), element('small', `SPLIT / ${task.input.split}`), element('br'), element('span', statusNames[attempt.status] ?? attempt.status, 'state'));
    const instruction = element('div'); instruction.append(element('p', attempt.generation_instruction), element('small', `ATTEMPT / ${attempt.attempt_id}`));
    const controls = element('div', undefined, 'actions');
    if (attempt.status === 'awaiting_approval') controls.append(button('批准模拟生成', async () => { await api(`/api/runs/${id()}/approve`, { attempt_id: attempt.attempt_id, actor: actor() }); await refresh(); notice('已批准本地模拟，不会调用外部模型。'); }));
    if (attempt.status === 'queued') {
      const select = element('select'); select.setAttribute('aria-label', `${task.task_id} 的模拟情形`);
      for (const [value, label] of [['normal', '正常保存'], ['download-failed', '模拟下载失败'], ['response-lost', '模拟响应丢失'], ['async-pending', '模拟异步等待']]) { const option = element('option', label); option.value = value; select.append(option); }
      controls.append(select, button('执行模拟', async () => { await api(`/api/runs/${id()}/simulate`, { task_id: task.task_id, scenario: select.value }); await refresh(); notice('模拟完成，请检查任务状态。'); }));
    }
    if (['generated', 'running', 'submitted'].includes(attempt.status)) controls.append(element('small', '使用顶部“恢复保存”继续。'));
    if (attempt.status === 'unknown') controls.append(element('small', '提交状态不明，保留预算，不自动重发。'));
    row.append(identity, instruction, controls); $('tasks').append(row);
  }
  $('artifacts').replaceChildren();
  if (!snapshot.artifacts.length) $('artifacts').append(element('p', '保存结果后，原图和结果会在这里并排显示。', 'empty'));
  for (const artifact of snapshot.artifacts) {
    const task = snapshot.tasks.find((row) => row.task_id === artifact.task_id);
    const card = element('article', undefined, 'artifact');
    card.append(element('h3', task.task_id), element('span', statusNames[artifact.status], 'state'));
    const compare = element('div', undefined, 'compare');
    for (const [path, caption] of [['source', '参考图 / 技术夹具'], ['image', '模拟结果 / 不是模型输出']]) {
      const figure = element('figure'); const image = element('img'); image.src = `/api/runs/${id()}/artifacts/${artifact.artifact_id}/${path}`; image.alt = `${task.task_id} ${caption}`;
      figure.append(image, element('figcaption', caption)); compare.append(figure);
    }
    card.append(compare, element('p', task.input.instruction));
    if (artifact.status === 'review_pending') {
      const reason = element('textarea'); reason.placeholder = '填写决定理由（必填）'; reason.setAttribute('aria-label', `${task.task_id} 审核理由`);
      const controls = element('div', undefined, 'actions');
      for (const [decision, label] of [['approve', '通过'], ['reject', '淘汰'], ['redo', '标记重做']]) controls.append(button(label, async () => {
        if (!reason.value.trim()) throw new Error('请填写审核理由');
        await api(`/api/runs/${id()}/review`, { artifact_id: artifact.artifact_id, decision, actor: actor(), reason: reason.value.trim() });
        await refresh(); notice('决定已记录；模拟图片仍不可用于训练。');
      }, decision === 'approve' ? '' : 'secondary'));
      card.append(reason, controls);
    } else {
      const review = snapshot.reviews.find((row) => row.artifact_id === artifact.artifact_id);
      if (review) card.append(element('p', `${review.actor} · ${review.reason}`));
    }
    $('artifacts').append(card);
  }
  $('trace').textContent = JSON.stringify({ mode: snapshot.mode, recovery, exports: snapshot.exports, actual_cost: snapshot.usage.actual_cost }, null, 2);
}
$('create').addEventListener('click', () => action(async () => { const value = $('run-id').value.trim(); const data = await api('/api/runs', value ? { run_id: value } : {}); runId = data.run_id; $('run-id').value = runId; remember(); render(data); notice('运行已创建。批准后才能执行本地模拟。'); }));
$('load').addEventListener('click', () => action(async () => { runId = $('run-id').value.trim(); await refresh(); notice('运行已载入。'); }));
$('resume').addEventListener('click', () => action(async () => { const result = await api(`/api/runs/${id()}/resume`, {}); await refresh(); notice(`恢复保存 ${result.saved} 张；未知提交未重发。`); }));
$('export').addEventListener('click', () => action(async () => { const result = await api(`/api/runs/${id()}/export`, {}); await refresh(); notice(`已导出 ${result.count} 条模拟记录到 ${result.display_directory}。仅技术样例，不可用于训练。`); }));
const restoredRun = restore();
if (restoredRun) action(async () => { await refresh(); notice('已恢复上次运行；如无数据请新建。'); });
else notice('准备就绪。新建运行以登记三条技术样例。');
