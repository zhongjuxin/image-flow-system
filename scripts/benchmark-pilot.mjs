import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PilotLedger } from '../lib/pilot/ledger.mjs';
import { buildPilotTasks } from '../lib/pilot/tasks.mjs';

const argv = process.argv.slice(2);
const get = (key, fallback) => { const index = argv.indexOf(key); return index === -1 ? fallback : argv[index + 1]; };
if (get('--mode', 'metadata-only') !== 'metadata-only') throw new Error('ONLY_METADATA_BENCHMARK_ALLOWED');
const count = Number(get('--tasks', 100000));
if (!Number.isSafeInteger(count) || count < 1 || count > 100000) throw new Error('INVALID_TASK_COUNT');
const directory = resolve('runtime-data/pilot-benchmark', `meta-${Date.now()}-${randomUUID().slice(0, 6)}`); await mkdir(directory, { recursive: true });
const ledger = new PilotLedger(resolve(directory, 'ledger.sqlite'));
const memoryStart = process.memoryUsage().rss;
const start = performance.now();
try {
  const template = (await buildPilotTasks({ count: 3 }));
  const chunk = 500;
  for (let offset = 0; offset < count; offset += chunk) {
    const page = Array.from({ length: Math.min(chunk, count - offset) }, (_, i) => { const n = offset + i; return { ...template[n % template.length], task_id: `meta-task-${String(n).padStart(6, '0')}`, variant_index: n }; });
    ledger.register(page);
  }
  let cursor = ''; let read = 0; let pages = 0;
  while (true) { const page = ledger.pageTasks({ cursor, limit: 200 }); if (!page.items.length) break; read += page.items.length; pages++; if (!page.nextCursor) break; cursor = page.nextCursor; }
  if (read !== count) throw new Error('PAGINATION_COUNT_MISMATCH');
  const report = { mode: 'metadata-only', task_count: count, pages, rows_read: read, elapsed_ms: Math.round(performance.now() - start), rss_delta_mib: Math.round((process.memoryUsage().rss - memoryStart) / 2 ** 20), image_files_created: 0, real_api_calls: 0, training_eligible: false, database: resolve(directory, 'ledger.sqlite') };
  await writeFile(resolve(directory, 'report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(report, null, 2));
} finally { ledger.close(); }
