import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { loadConfig, root } from '../scripts/common.mjs';

const pipeline = await import('../lib/offline-pipeline.mjs').catch(() => ({}));
const limits = (await loadConfig())[2];
async function setup(t) {
  assert.equal(typeof pipeline.openOfflineRun, 'function', '缺少离线闭环执行入口');
  const id = `test-${randomUUID()}`;
  const run = await pipeline.openOfflineRun(id);
  t.after(() => run.ledger.close());
  await run.initialize();
  return run;
}
async function simulate(run, task, scenario = 'normal') {
  const attempt = run.ledger.snapshot().attempts.find((row) => row.task_id === task.task_id);
  run.ledger.approveAttempt(attempt.attempt_id, 'test-operator');
  return run.simulate(task.task_id, scenario);
}
function review(run, artifact, decision = 'approve') {
  return run.review(artifact.artifact_id, decision, 'test-reviewer', 'technical simulation only');
}

test('模拟下载失败后恢复只保存结果，不重新预留生成请求', async (t) => {
  const run = await setup(t);
  const task = run.ledger.snapshot().tasks[0];
  const result = await simulate(run, task, 'download-failed');
  assert.equal(result.status, 'generated');
  const usage = run.ledger.snapshot().usage.reserved_requests;
  const resumed = await run.resume();
  assert.equal(resumed.saved, 1);
  assert.equal(run.ledger.snapshot().usage.reserved_requests, usage);
  assert.equal((await run.resume()).saved, 0);
  assert.equal(run.ledger.snapshot().artifacts.length, 1);
});

test('未知提交不重发，重入模拟也不再次计数', async (t) => {
  const run = await setup(t);
  const task = run.ledger.snapshot().tasks[0];
  assert.equal((await simulate(run, task, 'response-lost')).status, 'unknown');
  assert.equal((await run.resume()).saved, 0);
  await assert.rejects(run.simulate(task.task_id, 'normal'), /INVALID_STATE/);
  assert.equal(run.ledger.snapshot().usage.reserved_requests, 1);
  assert.equal(run.ledger.recoveryPlan()[0].action, 'manual_reconcile');
});

test('未批准不能模拟，不接受真实模式、非法目录或覆盖已有文件', async (t) => {
  const run = await setup(t);
  const task = run.ledger.snapshot().tasks[0];
  await assert.rejects(run.simulate(task.task_id, 'normal'), /INVALID_STATE/);
  await assert.rejects(run.simulate(task.task_id, 'real-api'), /MOCK_ONLY/);
  await assert.rejects(pipeline.openOfflineRun('../escape'), /INVALID_RUN_ID/);
  await assert.rejects(pipeline.openOfflineRun('CON'), /INVALID_RUN_ID/);
  await assert.rejects(run.export('production'), /MOCK_ONLY/);
});

test('导出只包含通过样本和完整 lineage，图片包可读回，重复导出不覆盖', async (t) => {
  const run = await setup(t);
  const tasks = run.ledger.snapshot().tasks;
  for (const task of tasks) await simulate(run, task);
  const artifacts = run.ledger.snapshot().artifacts;
  review(run, artifacts[0], 'approve');
  review(run, artifacts[1], 'reject');
  const result = await run.export('simulation_only', 'verified-export');
  assert.equal(result.count, 1);
  assert.equal(result.training_eligible, false);
  assert.equal(result.rows[0].task_id, tasks[0].task_id);
  assert.equal(result.rows[0].source_path.startsWith('images/'), true);
  assert.ok(result.rows[0].review_id && result.rows[0].workflow_version);
  assert.equal(run.ledger.snapshot().exports.length, 1);
  const readback = await pipeline.verifySimulationExport(result.directory, limits);
  assert.equal(readback.count, 1);
  await assert.rejects(run.export('simulation_only', 'verified-export'), /EXPORT_EXISTS/);
  const summary = JSON.parse(await readFile(resolve(result.directory, 'summary.json'), 'utf8'));
  assert.equal(summary.mode, 'simulation_only');
  assert.equal(summary.training_eligible, false);
});

test('篡改或缺失结果阻止导出，导出后的文件篡改会被读回发现', async (t) => {
  const run = await setup(t);
  await simulate(run, run.ledger.snapshot().tasks[0]);
  const artifact = run.ledger.snapshot().artifacts[0];
  review(run, artifact);
  const path = resolve(run.directory, artifact.path);
  const original = await readFile(path);
  await writeFile(path, Buffer.from('corrupt fixture'));
  await assert.rejects(run.export('simulation_only', 'bad'), /IMAGE|PNG|HASH/);
  await assert.rejects(stat(resolve(run.directory, 'exports/bad')), { code: 'ENOENT' });
  await writeFile(path, original);
  const result = await run.export('simulation_only', 'clean');
  await writeFile(resolve(result.directory, result.rows[0].output_path), Buffer.from('tampered'));
  await assert.rejects(pipeline.verifySimulationExport(result.directory, limits), /IMAGE|PNG|HASH/);
});

test('保存结果遇到不同内容的已有路径时拒绝覆盖，保持 generated 可恢复', async (t) => {
  const run = await setup(t);
  const task = run.ledger.snapshot().tasks[0];
  const result = await simulate(run, task, 'download-failed');
  await mkdir(resolve(run.directory, 'outputs'), { recursive: true });
  const path = resolve(run.directory, `outputs/${result.attempt_id}.png`);
  await writeFile(path, 'existing user content', { flag: 'wx' });
  await assert.rejects(run.resume(), /OUTPUT_CONFLICT/);
  assert.equal(await readFile(path, 'utf8'), 'existing user content');
  assert.equal(run.ledger.getAttempt(result.attempt_id).status, 'generated');
});

test('CSV 导出防止公式执行，未完成的导出不能当成有效数据包', async (t) => {
  const run = await setup(t);
  const task = run.ledger.snapshot().tasks[0];
  const prior = run.ledger.snapshot().attempts.find((row) => row.task_id === task.task_id);
  run.ledger.transition(prior.attempt_id, 'cancelled');
  const next = run.ledger.createAttempt(task.task_id, '=HYPERLINK("https://example.invalid")');
  run.ledger.approveAttempt(next.attempt_id, 'tester');
  await run.simulate(task.task_id, 'normal');
  review(run, run.ledger.snapshot().artifacts[0]);
  const result = await run.export('simulation_only', 'csv-safe');
  const csv = await readFile(resolve(result.directory, 'manifest.csv'), 'utf8');
  assert.ok(csv.includes("'=HYPERLINK"));
  const incomplete = resolve(run.directory, 'exports/incomplete');
  await mkdir(incomplete);
  await writeFile(resolve(incomplete, 'summary.json'), '{}');
  await assert.rejects(pipeline.verifySimulationExport(incomplete, limits), /INCOMPLETE_EXPORT/);
});

test('导出读回拒绝不完整 lineage，CSV 被改动也会被发现', async (t) => {
  const run = await setup(t);
  await simulate(run, run.ledger.snapshot().tasks[0]);
  review(run, run.ledger.snapshot().artifacts[0]);
  const result = await run.export('simulation_only', 'integrity');
  const csvPath = resolve(result.directory, 'manifest.csv');
  const csv = await readFile(csvPath, 'utf8');
  await writeFile(csvPath, 'altered CSV');
  await assert.rejects(pipeline.verifySimulationExport(result.directory, limits), /CSV|INTEGRITY/);
  await writeFile(csvPath, csv);
});

test('模拟异步任务恢复一次，缺失输出阻止导出，重复人工决定不新增审核', async (t) => {
  const run = await setup(t);
  const task = run.ledger.snapshot().tasks[0];
  const attempt = await simulate(run, task, 'async-pending');
  assert.equal(attempt.status, 'running');
  assert.equal((await run.resume()).saved, 1);
  const artifact = run.ledger.snapshot().artifacts[0];
  const first = review(run, artifact);
  assert.equal(review(run, artifact).review_id, first.review_id);
  const snapshot = run.ledger.snapshot();
  assert.equal(snapshot.reviews.length, 1);
  assert.equal(snapshot.usage.reserved_requests, 1);
  const missingPath = resolve(run.directory, artifact.path);
  const { rename } = await import('node:fs/promises');
  await rename(missingPath, `${missingPath}.test-moved`);
  await assert.rejects(run.export('simulation_only', 'missing-output'));
});

test('命令行端到端演示返回模拟统计，退出后可重新打开台账', async () => {
  const script = resolve(root, 'scripts/offline.mjs');
  const id = `demo-test-${randomUUID()}`;
  const result = spawnSync(process.execPath, [script, 'demo', id], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.mode, 'simulation_only');
  assert.equal(report.exported_count, 1);
  assert.equal(report.reserved_requests, 3);
  assert.equal(report.api_call_permitted, false);
  assert.equal(report.real_generated_image_count, 0);
  const status = spawnSync(process.execPath, [script, 'status', id], { cwd: root, encoding: 'utf8' });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).snapshot.tasks.length, 3);
  const invalid = spawnSync(process.execPath, [script, 'nonexistent', id], { cwd: root, encoding: 'utf8' });
  assert.equal(invalid.status, 1);
});
