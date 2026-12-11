import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root } from './common.mjs';

export function buildRehearsalWorkflow() {
  const node = (id, name, type, parameters, x, y = 0, version = 2) => ({ id, name, type: `n8n-nodes-base.${type}`, typeVersion: version, position: [x, y], parameters });
  const request = (id, name, method, path, x, body = null) => node(id, name, 'httpRequest', {
    method, url: `http://image-api:3210/api/pilot/${path}`,
    ...(method === 'POST' ? { sendHeaders: true, headerParameters: { parameters: [{ name: 'X-Image-Workflow', value: 'local-v1' }] }, sendBody: true, contentType: 'json', specifyBody: 'json', jsonBody: body } : {}),
    options: { timeout: 30000, redirect: { redirect: { followRedirects: false } } },
  }, x, 0, 4.2);
  const run = 'n8n-rehearsal-local-v1';
  const nodes = [
    node('manual', '01 点击执行开始演练', 'manualTrigger', {}, 0, 0, 1),
    request('create', '02 登记一个本地夹具任务', 'POST', 'runs', 260, JSON.stringify({ run_id: run, count: 1, concurrency: 1, max_requests: 1 })),
    request('start', '03 启动本地模拟', 'POST', `runs/${run}/start`, 520, '{}'),
    node('wait', '04 等待五秒（不收费）', 'wait', { resume: 'timeInterval', amount: 5, unit: 'seconds' }, 780, 0, 1.1),
    request('status', '05 查询实际台账状态', 'GET', `runs/${run}`, 1040),
    node('check', '06 确认演练成功', 'code', { mode: 'runOnceForAllItems', jsCode: "const v=$input.first().json;const s=v.stats;if(!s||s.mode!=='simulation_only'||s.tasks!==1||s.stored!==1||s.requestCount!==1||v.active)throw Error('LOCAL_REHEARSAL_NOT_COMPLETE');return [{json:{result:'本地演练完成；不是生图验收',run_id:v.run_id,mode:s.mode,fixture_images:s.stored,simulated_requests:s.requestCount,real_api_requests:0,training_eligible:false,note:'重复执行复用同一夹具任务，不创建真实调用。现在可以打开前面节点查看输入输出；不要Publish。'}}];" }, 1300),
    node('guide', '操作说明 · 不收费', 'stickyNote', { content: '## 不收费演练：直接点下方 Execute Workflow\n\n只处理1张预制几何夹具；不是原图编辑，不调用中转站，不需要API key。\n\n节点依次：登记任务 → 启动模拟 → 等待5秒 → 查询真实台账 → 确认完成。\n\n绿勾表示节点完成。点节点看右侧 Output。等待期间黄色/转圈正常。\n\n固定运行ID可重复执行：累计模拟请求始终1，真实请求始终0。\n\n不自动人审、不导出、不Publish；不改P5、P6/P7或旧画布。', width: 640, height: 320 }, 0, -380, 1),
  ];
  const connections = {};
  for (let index = 0; index < 5; index++) connections[nodes[index].name] = { main: [[{ node: nodes[index + 1].name, type: 'main', index: 0 }]] };
  return { id: 'imageLocalRehearsal01', name: '演练 / 本地夹具 · 不收费 · 点此执行', nodes, connections, active: false, settings: { executionOrder: 'v1', saveDataSuccessExecution: 'all', saveDataErrorExecution: 'all', saveManualExecutions: true, executionTimeout: 120 }, pinData: {}, tags: [] };
}
if (process.argv[1] && resolve(process.argv[1]) === resolve(root, 'scripts/build-rehearsal-workflow.mjs')) {
  const directory = resolve(root, 'workflows/rehearsal'); await mkdir(directory, { recursive: true });
  const path = resolve(directory, 'imageLocalRehearsal01.json'); const content = JSON.stringify(buildRehearsalWorkflow(), null, 2) + '\n';
  if (process.argv.includes('--check')) { if (await readFile(path, 'utf8') !== content) throw Error('REHEARSAL_WORKFLOW_OUTDATED'); }
  else await writeFile(path, content);
  console.log('本地夹具演练画布已生成或确认一致；不调用真实模型。');
}
