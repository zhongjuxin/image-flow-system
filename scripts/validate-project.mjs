import { readdir, readFile } from 'node:fs/promises';
import { resolve, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { root, loadJson, loadTasks, loadConfig } from './common.mjs';
import { buildWorkflow } from './build-workflow.mjs';
import { preflight } from '../lib/preflight.mjs';
import { inspectTaskFiles } from '../lib/files.mjs';
import { buildPilotWorkflows, buildBatchWorkflows } from './build-pilot-workflows.mjs';
import { buildRehearsalWorkflow } from './build-rehearsal-workflow.mjs';

const files = [];
async function walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (['runtime-data', '.git', 'node_modules'].includes(entry.name)) continue;
    const full = resolve(directory, entry.name);
    if (entry.isDirectory()) await walk(full);
    else files.push(full);
  }
}
await walk(root);
let jsonCount = 0, scriptCount = 0;
for (const file of files) {
  if (file.endsWith('.json')) { JSON.parse(await readFile(file, 'utf8')); jsonCount++; }
  if (file.endsWith('.mjs') || file.endsWith('.js')) {
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${relative(root, file)}\n${result.stderr}`);
    scriptCount++;
  }
}
const schema = await loadJson('schemas/task.schema.json');
const allowedKeywords = new Set(['$schema', '$id', 'title', 'type', 'additionalProperties', 'required', 'properties', 'const', 'enum', 'pattern', 'minLength', 'maxLength', 'minItems', 'maxItems', 'uniqueItems', 'items', 'minimum', 'maximum']);
function auditSchema(node) {
  for (const key of Object.keys(node)) assert.ok(allowedKeywords.has(key), `手写校验器不支持 schema 关键字：${key}`);
  for (const child of Object.values(node.properties ?? {})) auditSchema(child);
  if (node.items) auditSchema(node.items);
}
auditSchema(schema);
const workflow = await buildWorkflow();
assert.deepEqual(await loadJson('workflows/image-edit-preflight.json'), workflow);
assert.equal(workflow.active, false);
assert.equal(workflow.nodes.length, 3);
const ids = new Set(workflow.nodes.map((node) => node.id));
const names = new Set(workflow.nodes.map((node) => node.name));
assert.equal(ids.size, workflow.nodes.length);
for (const node of workflow.nodes) {
  assert.ok(['n8n-nodes-base.manualTrigger', 'n8n-nodes-base.code'].includes(node.type));
  assert.equal(Object.hasOwn(node, 'credentials'), false);
  if (node.type === 'n8n-nodes-base.code') {
    assert.equal(node.typeVersion, 2);
    assert.equal(node.parameters.mode, 'runOnceForAllItems');
    assert.equal(/\b(fetch|require|import|eval|process|XMLHttpRequest)\s*[.(]/.test(node.parameters.jsCode), false);
  }
}
for (const [from, output] of Object.entries(workflow.connections)) {
  assert.ok(names.has(from));
  for (const connection of output.main.flat()) assert.ok(names.has(connection.node));
}
for (const pilot of [...buildPilotWorkflows(), ...buildBatchWorkflows()]) {
  assert.deepEqual(await loadJson(`workflows/pilot/${pilot.id}.json`), pilot);
  assert.equal(pilot.active, false);
  for (const node of pilot.nodes) {
    assert.equal(Object.hasOwn(node, 'credentials'), false);
    if (node.type === 'n8n-nodes-base.httpRequest') assert.ok(node.parameters.url.includes(`http://image-api:3210/api/pilot/${pilot.id.startsWith('imageBatch') ? 'batches/' : 'runs/'}`));
    assert.ok(['manualTrigger', 'code', 'httpRequest', 'if', 'wait', 'stickyNote'].some((type) => node.type === `n8n-nodes-base.${type}`));
    assert.notEqual(node.retryOnFail, true);
  }
  const nodeNames = new Set(pilot.nodes.map((node) => node.name));
  for (const [name, output] of Object.entries(pilot.connections)) {
    assert.ok(nodeNames.has(name));
    for (const connection of output.main.flat()) assert.ok(nodeNames.has(connection.node));
  }
}
const rehearsal = buildRehearsalWorkflow();
assert.deepEqual(await loadJson('workflows/rehearsal/imageLocalRehearsal01.json'), rehearsal);
assert.equal(rehearsal.active, false);
const rehearsalNames = new Set(rehearsal.nodes.map((node) => node.name));
for (const node of rehearsal.nodes) {
  assert.equal(Object.hasOwn(node, 'credentials'), false); assert.notEqual(node.retryOnFail, true);
  if (node.type === 'n8n-nodes-base.httpRequest') assert.ok(node.parameters.url.startsWith('http://image-api:3210/api/pilot/runs'));
}
for (const output of Object.values(rehearsal.connections)) for (const connection of output.main.flat()) assert.ok(rehearsalNames.has(connection.node));
const tasks = await loadTasks();
const config = await loadConfig();
assert.equal(preflight(tasks, ...config).valid, true);
const inspected = await inspectTaskFiles(tasks, root, config[2]);
assert.equal(inspected.length, 3);
console.log(`通过：${jsonCount} 个 JSON、${scriptCount} 个脚本语法、schema 支持范围、工作流连线/离线节点及 ${inspected.length} 张 PNG。`);
