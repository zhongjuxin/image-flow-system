import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root } from './common.mjs';

function node(name, type, parameters, x, typeVersion = 2) {
  return { id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), name, type: `n8n-nodes-base.${type}`, typeVersion, position: [x, 0], parameters };
}
function code(name, jsCode, x) { return node(name, 'code', { mode: 'runOnceForAllItems', jsCode }, x); }
function http(name, url, body, x, method = 'POST') {
  return node(name, 'httpRequest', {
    method, url, sendHeaders: true, headerParameters: { parameters: [{ name: 'X-Image-Workflow', value: 'local-v1' }] },
    ...(method === 'POST' ? { sendBody: true, contentType: 'json', specifyBody: 'json', jsonBody: body } : {}),
    options: { timeout: 30000, batching: { batch: { batchSize: 1, batchInterval: 100 } }, redirect: { redirect: { followRedirects: false } }, response: { response: { responseFormat: 'json' } } },
  }, x, 4.2);
}
function workflow(id, name, nodes) {
  const connections = {};
  for (let index = 0; index < nodes.length - 1; index++) connections[nodes[index].name] = { main: [[{ node: nodes[index + 1].name, type: 'main', index: 0 }]] };
  return { id, name, nodes, connections, active: false, settings: { executionOrder: 'v1', saveDataSuccessExecution: 'none', saveDataErrorExecution: 'none', saveManualExecutions: false }, pinData: {}, tags: [] };
}
const trigger = () => node('Manual Start', 'manualTrigger', {}, 0, 1);
const validateRun = "const value=$input.first().json; if(typeof value.run_id!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value.run_id))throw new Error('INVALID_RUN_ID'); return [{json:value}];";
export async function buildImageWorkflows() {
  const main = workflow('imageMainLocal03', 'Image / 01 · Generate Local Simulation', [
    trigger(),
    code('Run Settings', "return [{json:{run_id:'n8n-'+$execution.id,actor:'local-n8n-operator',scenario:'normal'}}];", 240),
    http('Register Tasks', 'http://image-api:3210/api/runs', '={{ JSON.stringify({run_id: $json.run_id}) }}', 480),
    code('Select New Attempts', "const value=$input.first().json; const settings=$('Run Settings').first().json; return value.snapshot.attempts.filter(a=>a.status==='awaiting_approval').map(a=>({json:{run_id:value.run_id,attempt_id:a.attempt_id,task_id:a.task_id,actor:settings.actor,scenario:settings.scenario}}));", 720),
    node('One Task At A Time', 'splitInBatches', { batchSize: 1, options: {} }, 840, 3),
    http('Approve Mock Generation', '={{ "http://image-api:3210/api/runs/" + $json.run_id + "/approve" }}', '={{ JSON.stringify({attempt_id:$json.attempt_id,actor:$json.actor}) }}', 960),
    http('Simulate Image Edit', '={{ "http://image-api:3210/api/runs/" + $("Select New Attempts").item.json.run_id + "/simulate" }}', '={{ JSON.stringify({task_id:$json.task_id,scenario:$("Select New Attempts").item.json.scenario}) }}', 1200),
    code('Await Human Review', "return $input.all().map(item=>({json:{...item.json,next_action:'Open http://127.0.0.1:3210 and load this run for per-image review',run_id:$('Run Settings').first().json.run_id,api_call_permitted:false,training_eligible:false}}));", 1440),
  ]);
  main.connections['One Task At A Time'] = { main: [[{ node: 'Await Human Review', type: 'main', index: 0 }], [{ node: 'Approve Mock Generation', type: 'main', index: 0 }]] };
  main.connections['Simulate Image Edit'] = { main: [[{ node: 'One Task At A Time', type: 'main', index: 0 }]] };
  const recover = workflow('imageRecoverLocal03', 'Image / 02 · Recover Local Results', [
    trigger(), code('Run Settings', "return [{json:{run_id:'replace-with-run-id'}}];", 240),
    code('Validate Run', validateRun, 480),
    http('Recover Without Resubmission', '={{ "http://image-api:3210/api/runs/" + $json.run_id + "/resume" }}', '{}', 720),
  ]);
  const review = workflow('imageReviewLocal03', 'Image / 03 · Record Human Review', [
    trigger(), code('Review Settings', "return [{json:{run_id:'replace-with-run-id',artifact_id:'',decision:'',actor:'local-reviewer',reason:''}}];", 240),
    code('Validate Review Decision', "const v=$input.first().json;if(!v.run_id||!v.artifact_id||!['approve','reject','redo'].includes(v.decision)||!v.actor||!v.reason?.trim())throw new Error('REVIEW_INPUT_REQUIRED');return [{json:v}];", 480),
    http('Record Per Image Review', '={{ "http://image-api:3210/api/runs/" + $json.run_id + "/review" }}', '={{ JSON.stringify({artifact_id:$json.artifact_id,decision:$json.decision,actor:$json.actor,reason:$json.reason}) }}', 720),
  ]);
  const output = workflow('imageExportLocal03', 'Image / 04 · Export Approved Simulation', [
    trigger(), code('Run Settings', "return [{json:{run_id:'replace-with-run-id'}}];", 240),
    code('Validate Run', validateRun, 480),
    http('Export Approved Only', '={{ "http://image-api:3210/api/runs/" + $json.run_id + "/export" }}', '{}', 720),
  ]);
  return [main, recover, review, output];
}
const names = ['image-edit-main.json', 'image-recovery.json', 'image-review.json', 'dataset-export.json'];
if (process.argv[1] && resolve(process.argv[1]) === resolve(root, 'scripts/build-image-workflows.mjs')) {
  const workflows = await buildImageWorkflows();
  for (let index = 0; index < workflows.length; index++) {
    const path = resolve(root, 'workflows', names[index]);
    const content = JSON.stringify(workflows[index], null, 2) + '\n';
    if (process.argv.includes('--check')) {
      if (await readFile(path, 'utf8') !== content) throw new Error('WORKFLOW_OUTDATED');
    } else await writeFile(path, content);
  }
  console.log(process.argv.includes('--check') ? '四条 image 工作流与生成源一致。' : '已生成主流程、恢复、审核和导出工作流。');
}
