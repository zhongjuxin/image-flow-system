import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { preflight, isSafeInputPath } from '../lib/preflight.mjs';
import { inspectPng, inspectTaskFiles } from '../lib/files.mjs';
import { checkReadiness } from '../lib/readiness.mjs';
import { root, loadTasks, loadConfig, loadJson } from '../scripts/common.mjs';
import { buildWorkflow } from '../scripts/build-workflow.mjs';
import { makePng } from '../scripts/build-fixtures.mjs';

const tasks = await loadTasks();
const [schema, preset, limits] = await loadConfig();
const check = (rows = structuredClone(tasks), customPreset = preset, customLimits = limits) => preflight(rows, schema, customPreset, customLimits);
const mutate = (fn) => { const rows = structuredClone(tasks); fn(rows); return check(rows); };

test('三条输入通过离线预检，但不允许 API 调用且生成数为零', () => {
  const report = check();
  assert.equal(report.valid, true);
  assert.equal(report.api_call_permitted, false);
  assert.equal(report.generated_image_count, 0);
  assert.equal(report.file_checks_performed, false);
  assert.equal(report.prepared_tasks[0].generation_instruction, tasks[0].instruction);
  assert.ok(report.blockers.some((item) => item.includes('上传授权')));
});

test('缺少图片、空指令、类型错误均拒绝', () => {
  for (const change of [(t) => delete t.input_images, (t) => { t.instruction = '  '; }, (t) => { t.candidate_count = '1'; }, (t) => { t.rights = null; }, (t) => { t.schema_version = '2.0'; }]) {
    assert.equal(mutate((rows) => change(rows[0])).valid, false);
  }
  assert.equal(check([]).valid, false);
  assert.equal(check([null]).valid, false);
});

test('拒绝自定义供应商、模型、参数和认证字段', () => {
  for (const key of ['api_url', 'model', 'parameters', 'Authorization', '__proto__']) {
    const rows = structuredClone(tasks);
    Object.defineProperty(rows[0], key, { value: 'untrusted', enumerable: true });
    const report = check(rows);
    assert.equal(report.valid, false);
    assert.deepEqual(report.prepared_tasks, []);
    assert.equal(JSON.stringify(report).includes('untrusted'), false);
  }
});

test('路径拒绝绝对地址、URL、路径穿越、Windows 设备和非 PNG', () => {
  for (const path of ['https://example.com/a.png', 'http://127.0.0.1/a.png', 'C:/a.png', '/inputs/a.png', 'inputs/../a.png', 'inputs//a.png', 'inputs/a.jpg', 'inputs\\a.png', 'inputs/CON.png', 'inputs/a%2f.png']) {
    assert.equal(isSafeInputPath(path), false, path);
    assert.equal(mutate((rows) => { rows[0].input_images = [path]; }).valid, false);
  }
});

test('重复任务、跨批次、未知预设和关闭人工关口均拒绝', () => {
  for (const change of [
    (rows) => { rows[1].task_id = rows[0].task_id; },
    (rows) => { rows[1].batch_id = 'other'; },
    (rows) => { rows[1].preset_id = 'unknown'; },
    (rows) => { rows[1].require_post_review = false; },
    (rows) => { rows[1].require_pre_approval = false; },
  ]) assert.equal(mutate(change).valid, false);
});

test('同源分组、原图标识和文件路径不能冲突', () => {
  assert.equal(mutate((rows) => { rows[1].source_group_id = rows[0].source_group_id; }).valid, false);
  assert.equal(mutate((rows) => { rows[1].source_id = rows[0].source_id; }).valid, false);
  assert.equal(mutate((rows) => { rows[1].input_images = rows[0].input_images; }).valid, false);
});

test('任务、候选、总数量和篡改离线设置均被阻断', () => {
  assert.equal(check([...tasks, tasks[0]]).valid, false);
  assert.equal(mutate((rows) => { rows[0].candidate_count = 2; }).valid, false);
  assert.equal(check(tasks, preset, { ...limits, max_total_candidates: 2 }).valid, false);
  assert.equal(check(tasks, preset, { ...limits, real_api_enabled: true }).valid, false);
  assert.equal(check(tasks, { ...preset, model: 'unapproved' }).valid, false);
});

test('真实 PNG 验证包含格式、CRC、像素数据、大小和尺寸', () => {
  const png = makePng();
  assert.equal(inspectPng(png, limits).width, 64);
  assert.throws(() => inspectPng(Buffer.from('not an image'), limits));
  const damaged = Buffer.from(png); damaged[45] ^= 1;
  assert.throws(() => inspectPng(damaged, limits), /CRC/);
  assert.throws(() => inspectPng(png.subarray(0, png.length - 2), limits));
  assert.throws(() => inspectPng(png, { ...limits, max_input_bytes: 10 }));
  assert.throws(() => inspectPng(png, { ...limits, max_pixels: 100 }));
});

test('三张实际样例可读取且哈希不同', async () => {
  const files = await inspectTaskFiles(tasks, root, limits);
  assert.equal(files.length, 3);
  assert.equal(new Set(files.map((file) => file.sha256)).size, 3);
  const invalid = structuredClone(tasks); invalid[0].input_images = ['examples/images/missing.png'];
  await assert.rejects(inspectTaskFiles(invalid, root, limits));
});

test('n8n Code 节点实际执行结果与命令行共享逻辑一致', async () => {
  const workflow = await buildWorkflow();
  const sample = vm.runInNewContext(`(function () { ${workflow.nodes[1].parameters.jsCode} })()`, {}, { timeout: 1000 });
  const actual = vm.runInNewContext(`(function () { ${workflow.nodes[2].parameters.jsCode} })()`, { $input: { all: () => sample } }, { timeout: 1000 });
  assert.deepEqual(JSON.parse(JSON.stringify(actual[0].json)), check());
  sample[0].json.candidate_count = 50;
  const rejected = vm.runInNewContext(`(function () { ${workflow.nodes[2].parameters.jsCode} })()`, { $input: { all: () => sample } }, { timeout: 1000 });
  assert.equal(rejected[0].json.valid, false);
  assert.equal(rejected[0].json.api_call_permitted, false);
});

test('命令行预检和接入阻断返回约定的退出码', () => {
  const invoke = (script) => spawnSync(process.execPath, [resolve(root, script)], { cwd: root, encoding: 'utf8' });
  const offline = invoke('scripts/preflight.mjs');
  assert.equal(offline.status, 0);
  assert.equal(JSON.parse(offline.stdout).file_checks_performed, true);
  const blocked = invoke('scripts/check-readiness.mjs');
  assert.equal(blocked.status, 2);
  assert.equal(JSON.parse(blocked.stdout).api_call_permitted, false);
});

test('接入资料不完整时阻断，并且完整资料也不自动开通 API', async () => {
  const config = await loadJson('config/provider-readiness.json');
  const report = checkReadiness(config);
  assert.equal(report.ready_for_adapter_implementation, false);
  assert.equal(config.reference_image_edit_verified, true);
  assert.ok(report.missing.includes('output_training_permitted'));
  const filled = structuredClone(config);
  for (const [key, value] of Object.entries(filled)) {
    if (value === null) filled[key] = 'confirmed-example';
    if (value === false) filled[key] = true;
  }
  Object.assign(filled, { status: 'approved_for_pilot', execution_mode: 'sync', input_transport: 'multipart', output_transport: 'url', approved_at: '2026-10-27T00:00:00Z', test_budget: { approved: true, max_requests: 3, max_candidates: 3, max_cost: 1, currency: 'USD' } });
  assert.equal(checkReadiness(filled).ready_for_adapter_implementation, true);
  assert.equal(checkReadiness(filled).api_call_permitted, false);
  filled.test_budget.max_cost = '1';
  assert.equal(checkReadiness(filled).ready_for_adapter_implementation, false);
});
