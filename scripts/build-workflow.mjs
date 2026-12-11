import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root, loadConfig, loadTasks } from './common.mjs';

export async function buildWorkflow() {
  const [schema, preset, limits] = await loadConfig();
  const tasks = await loadTasks();
  const shared = (await readFile(resolve(root, 'lib/preflight.mjs'), 'utf8')).replace(/^export /gm, '');
  const jsCode = `${shared}\nconst schema = ${JSON.stringify(schema)};\nconst preset = ${JSON.stringify(preset)};\nconst limits = ${JSON.stringify(limits)};\nconst report = preflight($input.all().map(item => item.json), schema, preset, limits);\nreturn [{ json: report }];\n`;
  return {
    name: 'Image Edit — OFFLINE Preflight Only',
    nodes: [
      { parameters: {}, id: 'd1130960-96fb-45c8-8e55-e6c6a7d7a2e1', name: 'Manual — No API Calls', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0] },
      { parameters: { mode: 'runOnceForAllItems', jsCode: `return ${JSON.stringify(tasks, null, 2)}.map(json => ({ json }));` }, id: '19ef2a12-d2ed-42f0-8baa-2395707067cc', name: 'Three Synthetic Input Tasks', type: 'n8n-nodes-base.code', typeVersion: 2, position: [260, 0] },
      { parameters: { mode: 'runOnceForAllItems', jsCode }, id: 'f258581d-5d0b-408b-8428-92b4940bb1b6', name: 'Validate — API Permanently Blocked', type: 'n8n-nodes-base.code', typeVersion: 2, position: [520, 0] },
    ],
    connections: {
      'Manual — No API Calls': { main: [[{ node: 'Three Synthetic Input Tasks', type: 'main', index: 0 }]] },
      'Three Synthetic Input Tasks': { main: [[{ node: 'Validate — API Permanently Blocked', type: 'main', index: 0 }]] },
    },
    active: false,
    settings: { executionOrder: 'v1', saveDataSuccessExecution: 'none', saveDataErrorExecution: 'none', saveManualExecutions: false },
    pinData: {},
    tags: [],
  };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(root, 'scripts/build-workflow.mjs')) {
  const target = resolve(root, 'workflows/image-edit-preflight.json');
  const content = `${JSON.stringify(await buildWorkflow(), null, 2)}\n`;
  if (process.argv.includes('--check')) {
    if (await readFile(target, 'utf8') !== content) throw new Error('工作流生成物已过期；运行 node scripts/build-workflow.mjs');
    console.log('工作流生成物与源文件一致。');
  } else {
    await mkdir(resolve(root, 'workflows'), { recursive: true });
    await writeFile(target, content, { flag: 'w' });
    console.log('已生成离线工作流 workflows/image-edit-preflight.json');
  }
}
