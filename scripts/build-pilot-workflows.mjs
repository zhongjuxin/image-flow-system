import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root } from './common.mjs';

function node(name, type, parameters, x, version = 2) { return { id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), name, type: `n8n-nodes-base.${type}`, typeVersion: version, position: [x, 0], parameters }; }
export function buildPilotWorkflows() {
  return ['start', 'pause', 'status', 'export'].map((action) => {
    const method = action === 'status' ? 'GET' : 'POST';
    const nodes = [
      node('Manual Start', 'manualTrigger', {}, 0, 1),
      node('Pilot Settings', 'code', { mode: 'runOnceForAllItems', jsCode: "return [{json:{run_id:'replace-with-local-pilot-run-id'}}];" }, 250),
      node('Validate Run', 'code', { mode: 'runOnceForAllItems', jsCode: "const v=$input.first().json;if(typeof v.run_id!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(v.run_id)||v.run_id==='replace-with-local-pilot-run-id')throw new Error('PILOT_RUN_REQUIRED');return [{json:v}];" }, 500),
      node(`Pilot ${action}`, 'httpRequest', { method, url: `={{ "http://image-api:3210/api/pilot/runs/" + $json.run_id + "${action === 'status' ? '' : '/' + action}" }}`, ...(method === 'POST' ? { sendHeaders: true, headerParameters: { parameters: [{ name: 'X-Image-Workflow', value: 'local-v1' }] }, sendBody: true, contentType: 'json', specifyBody: 'json', jsonBody: '{}' } : {}), options: { timeout: 30000, redirect: { redirect: { followRedirects: false } } } }, 750, 4.2),
    ];
    const connections = {}; for (let i = 0; i < nodes.length - 1; i++) connections[nodes[i].name] = { main: [[{ node: nodes[i + 1].name, type: 'main', index: 0 }]] };
    return { id: `pilotControl${action}`, name: `Pilot / ${action} · Local Fixture Only`, nodes, connections, active: false, settings: { executionOrder: 'v1', saveDataSuccessExecution: 'none', saveDataErrorExecution: 'none', saveManualExecutions: false }, pinData: {}, tags: [] };
  });
}

export function buildBatchWorkflows() {
  const settings = () => node('Batch Settings', 'code', { mode: 'runOnceForAllItems', jsCode: "return [{json:{batchId:'replace-with-batch-id',fingerprint:'replace-with-manifest-sha256'}}];" }, 220);
  const validate = () => node('Validate Batch', 'code', { mode: 'runOnceForAllItems', jsCode: "const v=$input.first().json;if(typeof v.batchId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(v.batchId)||v.batchId==='replace-with-batch-id'||!/^[a-f0-9]{64}$/.test(v.fingerprint))throw Error('BATCH_SETTINGS_REQUIRED');return [{json:v}];" }, 440);
  const request = (name, action, method, x, body = null) => node(name, 'httpRequest', { method, url: `={{ "http://image-api:3210/api/pilot/batches/" + $('Batch Settings').first().json.batchId + "${action ? '/' + action : ''}" }}`, ...(method === 'POST' ? { sendHeaders: true, headerParameters: { parameters: [{ name: 'X-Image-Workflow', value: 'local-v1' }] }, sendBody: true, contentType: 'json', specifyBody: 'json', jsonBody: body } : {}), options: { timeout: 30000, redirect: { redirect: { followRedirects: false } } } }, x, 4.2);
  const check = () => node('Check Approved Manifest', 'code', { mode: 'runOnceForAllItems', jsCode: "const v=$input.first().json;const c=$('Batch Settings').first().json;if(v.fingerprint!==c.fingerprint||!v.approved)throw Error('BATCH_NOT_APPROVED');return [{json:v}];" }, 880);
  const router = () => node('Route Step State', 'code', { mode: 'runOnceForAllItems', jsCode: "const v=$input.first().json;const c=$('Batch Settings').first().json;if(v.fingerprint!==c.fingerprint||!v.approved)throw Error('BATCH_NOT_APPROVED');const waiting=['queued','running'].includes(v.state);if(!waiting&&v.state!=='ready'&&v.state!=='awaiting_human_review')throw Error('BATCH_NEEDS_HUMAN_OR_PAUSED');if(waiting&&v.current?.queuedAt&&Date.now()-v.current.queuedAt>1800000)throw Error('BATCH_WAIT_DEADLINE_REQUIRES_CHECK');return [{json:{...v,waiting,advance:v.state==='ready'}}];" }, 1100);
  const condition = (name, field, x) => node(name, 'if', { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 }, conditions: [{ id: field, leftValue: `={{ $json.${field} }}`, rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' }, options: {} }, x, 2.2);
  const next = request('Queue Next Step', 'next', 'POST', 1540, '={{ JSON.stringify({ fingerprint: $("Batch Settings").first().json.fingerprint, expectedStep: $json.current.index }) }}');
  const wait = node('Wait Before Status', 'wait', { resume: 'timeInterval', amount: 5, unit: 'seconds' }, 1780, 1.1);
  const read = request('Read Step Progress', '', 'GET', 2000);
  const guide = { ...node('Operator Guide', 'stickyNote', { content: '## Approved batch control\n1. Host prepares manifest and starts worker.\n2. Workbench approves fingerprint + request limits.\n3. Fill Batch Settings, Execute Workflow.\n4. Green nodes show control operations; Read Step Progress contains current run/stage/count.\n5. Paused/unknown/needs_human stops, never regenerates.\n6. Complete means generation/review stages ended, NOT human quality approval.\nNo images or provider API key in this workflow.', height: 300, width: 430 }, 0, 1), position: [0, -360] };
  const nodes = [node('Manual Start', 'manualTrigger', {}, 0, 1), settings(), validate(), request('Read Batch Preflight', 'preflight', 'GET', 660), check(), router(), condition('Step In Flight', 'waiting', 1320), condition('Has Next Step', 'advance', 1320), next, wait, read, node('Await Human Review', 'code', { mode: 'runOnceForAllItems', jsCode: "return [{json:{...$input.first().json,note:'Open workbench: human review and approved-only export; no automatic approval.'}}];" }, 1560), guide];
  const connections = {};
  const connect = (from, to, output = 0) => { connections[from] ??= { main: [] }; connections[from].main[output] ??= []; connections[from].main[output].push({ node: to, type: 'main', index: 0 }); };
  for (const [from, to] of [['Manual Start','Batch Settings'],['Batch Settings','Validate Batch'],['Validate Batch','Read Batch Preflight'],['Read Batch Preflight','Check Approved Manifest'],['Check Approved Manifest','Route Step State'],['Route Step State','Step In Flight'],['Step In Flight','Wait Before Status'],['Has Next Step','Queue Next Step'],['Queue Next Step','Wait Before Status'],['Wait Before Status','Read Step Progress'],['Read Step Progress','Route Step State']]) connect(from,to);
  connect('Step In Flight','Has Next Step',1); connect('Has Next Step','Await Human Review',1);
  const base = { active: false, settings: { executionOrder: 'v1', executionTimeout: 86400 }, pinData: {}, tags: [] };
  const flows = [{ ...base, id: 'imageBatchExecute', name: 'Image Batch / Execute · Approved Manifest', nodes, connections }];
  for (const action of ['pause', 'resume', 'status']) {
    const n = [node('Manual Start','manualTrigger',{},0,1), settings(), validate(), request(`Batch ${action}`, action === 'status' ? '' : action, action === 'status' ? 'GET' : 'POST', 660, '={{ JSON.stringify({ fingerprint: $("Batch Settings").first().json.fingerprint }) }}')];
    const links = {}; for (let i=0;i<n.length-1;i++) links[n[i].name] = { main: [[{node:n[i+1].name,type:'main',index:0}]] };
    flows.push({ ...base, id: `imageBatch${action}`, name: `Image Batch / ${action} · Bound Control`, nodes:n, connections:links });
  }
  return flows;
}
if (process.argv[1] && resolve(process.argv[1]) === resolve(root, 'scripts/build-pilot-workflows.mjs')) {
  const directory = resolve(root, 'workflows/pilot'); await mkdir(directory, { recursive: true });
  for (const workflow of [...buildPilotWorkflows(), ...buildBatchWorkflows()]) { const path = resolve(directory, `${workflow.id}.json`); const content = JSON.stringify(workflow, null, 2) + '\n'; if (process.argv.includes('--check')) { if (await readFile(path, 'utf8') !== content) throw new Error('PILOT_WORKFLOW_OUTDATED'); } else await writeFile(path, content); }
  console.log('Pilot 模拟画布4条＋已批准批次控制画布4条；均未激活，控制画布不直接接触图片或密钥。');
}
