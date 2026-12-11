import { mkdir, writeFile, open } from 'node:fs/promises';
import { resolve } from 'node:path';

const escape = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
export function buildPilotReport(stats, { runId = null, count = null } = {}) {
  return { schema_version: '1.0', run_id: runId, mode: 'simulation_only', training_eligible: false, requested_count: count, ...stats, generated_at: new Date().toISOString() };
}
export async function writeContactSheet({ ledger, directory }) {
  await mkdir(directory, { recursive: true }); const path = resolve(directory, 'contact-sheet.html'); const handle = await open(path, 'w');
  try {
    await handle.write('<!doctype html><meta charset="utf-8"><title>Pilot task manifest</title><style>body{font-family:system-ui;margin:24px}article{padding:12px;border-bottom:1px solid #ddd}h3{font-size:13px}p{font-size:11px}</style><body><h1>Pilot task manifest</h1><p>mode=simulation_only training_eligible=false</p><p>本文件为完整任务清单；图片对比和审核请使用本地工作台。</p>');
    let cursor = '';
    while (true) {
      const page = ledger.pageTasks({ cursor, limit: 200 });
      for (const task of page.items) await handle.write(`<article><h3>${escape(task.task_id)}</h3><p>${escape(task.instruction)}</p><p>state=${escape(task.state)} attempt=${escape(task.attempt_id ?? 'none')}</p></article>\n`);
      if (!page.nextCursor) break; cursor = page.nextCursor;
    }
    await handle.write('</body>');
  } finally { await handle.close(); }
  return path;
}
export async function writeReport({ ledger, directory, runId = null, count = null }) {
  const report = buildPilotReport(ledger.stats(), { runId, count }); await mkdir(directory, { recursive: true }); const path = resolve(directory, 'report.json');
  await writeFile(path, JSON.stringify(report, null, 2) + '\n'); return { path, report };
}
