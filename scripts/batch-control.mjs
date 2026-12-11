import { readFile, realpath, lstat } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { root } from './common.mjs';
import { listBatchIds, prepareBatchManifest, batchId } from '../lib/pilot/batches.mjs';
import { PilotService } from '../lib/pilot/service.mjs';

try {
  const [command, ...rest] = process.argv.slice(2); const options = {};
  for (let index = 0; index < rest.length; index += 2) { const key = rest[index]; if (!['--id', '--selection'].includes(key) || options[key] || !rest[index + 1]) throw Error('INVALID_ARGUMENT'); options[key] = rest[index + 1]; }
  if (!['prepare', 'status', 'worker'].includes(command)) throw Error('INVALID_ARGUMENT');
  const service = new PilotService(); const controller = service.batches;
  if (command === 'prepare') {
    const id = batchId(options['--id']); const path = resolve(root, options['--selection'] ?? ''); const rel = relative(resolve(root, 'runtime-data'), path);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw Error('LOCAL_SELECTION_REQUIRED');
    const actualRoot = await realpath(resolve(root, 'runtime-data')); const actualPath = await realpath(path); const actualRel = relative(actualRoot, actualPath); const info = await lstat(actualPath);
    if (!actualRel || actualRel.startsWith('..') || isAbsolute(actualRel) || !info.isFile() || info.size > 1024 * 1024) throw Error('LOCAL_SELECTION_REQUIRED');
    const selection = JSON.parse(await readFile(actualPath, 'utf8')); const policy = JSON.parse(await readFile(resolve(root, 'config/pilot-single.json'), 'utf8'));
    const rules = JSON.parse(await readFile(resolve(root, policy.rules), 'utf8')); const generation = JSON.parse(await readFile(resolve(root, policy.generationConfig), 'utf8')); const index = JSON.parse(await readFile(resolve(root, policy.snapshot), 'utf8'));
    if (!Array.isArray(selection.sources)) throw Error('INVALID_BATCH_SELECTION');
    if ((selection.phase ?? 'probe') === 'P6') throw Error('P6_WEB_SELECTION_REQUIRED');
    const selections = selection.sources.map((item) => { const source = index.sources.find((row) => row.id === item.sourceId && row.validation === 'valid_png'); if (!source || !Number.isInteger(item.variants) || item.variants < 1 || item.variants > 2) throw Error('INVALID_BATCH_SELECTION'); return { source, variants: item.variants }; });
    await prepareBatchManifest({ id, selections, generation, policy, rules, phase: selection.phase ?? 'probe', collection: selection.collection ?? 'unassigned', chunkIndex: selection.chunkIndex ?? null, campaignId: selection.campaignId ?? null, predecessorId: selection.predecessorId ?? null });
    console.log(JSON.stringify(await controller.register(id), null, 2));
  } else if (command === 'status') console.log(JSON.stringify(controller.status(batchId(options['--id'])), null, 2));
  else {
    if (process.platform !== 'win32') throw Error('BATCH_HOST_WORKER_WINDOWS_REQUIRED');
    let stopping = false; for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stopping = true; });
    console.log('宿主批次 worker 已启动：仅领取 n8n/控制接口排队的已批准单步；不自动创建或扩量。');
    while (!stopping) {
      for (const id of options['--id'] ? [batchId(options['--id'])] : listBatchIds(controller.home)) {
        if (stopping) break;
        try { const before = controller.status(id); const after = await controller.processOne(id); if (before.completedSteps !== after.completedSteps || before.state !== after.state) console.log(JSON.stringify({ batchId: id, state: after.state, completedSteps: after.completedSteps, current: after.current?.stepId ?? null })); }
        catch (error) { console.error(JSON.stringify({ batchId: id, error: /^[A-Z][A-Z0-9_]*$/.test(error.message) ? error.message : 'BATCH_WORKER_FAILED' })); }
      }
      if (!stopping) await new Promise((done) => setTimeout(done, 1000));
    }
    await service.stop(); console.log('宿主 worker 已等待在途步骤结束并停止。');
  }
} catch (error) { console.error(JSON.stringify({ error: /^[A-Z][A-Z0-9_]*$/.test(error.message) ? error.message : 'BATCH_CONTROL_FAILED', training_eligible: false })); process.exitCode = 2; }
