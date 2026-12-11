import { spawnSync } from 'node:child_process';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildImageWorkflows } from './build-image-workflows.mjs';
import { root, loadConfig } from './common.mjs';
import { verifySimulationExport } from '../lib/offline-pipeline.mjs';

const directory = resolve(root, 'runtime-data/n8n-acceptance');
await mkdir(directory, { recursive: true });
const report = { mode: 'simulation_only', real_api_calls: 0, training_eligible: false, checks: [] };
const base = 'http://127.0.0.1:3210';
async function api(path, data) {
  const response = await fetch(base + path, data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Image-Workflow': 'local-v1' }, body: JSON.stringify(data) });
  const result = await response.json();
  assert.ok(response.ok, `${response.status}: ${result.error}`);
  return result;
}
function docker(args) {
  const result = spawnSync('docker', ['compose', '-f', 'deployment/compose.yaml', 'exec', '-T', ...args], { cwd: root, encoding: 'utf8', timeout: 180000, maxBuffer: 20 * 1024 * 1024, env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
  if (result.status !== 0) throw new Error(`n8n command failed (${result.status}); inspect acceptance log`);
  return result.stdout;
}
async function execute(workflow, name) {
  const path = resolve(directory, `${name}.json`);
  await writeFile(path, JSON.stringify(workflow, null, 2) + '\n');
  const containerPath = `/home/node/.n8n/acceptance-${name}.json`;
  const copy = spawnSync('docker', ['cp', path, `image-workflows-n8n-1:${containerPath}`], { cwd: root, encoding: 'utf8' });
  assert.equal(copy.status, 0, copy.stderr);
  docker(['n8n', 'n8n', 'import:workflow', `--input=${containerPath}`]);
  const result = spawnSync('docker', ['compose', '-f', 'deployment/compose.yaml', 'exec', '-T', '-e', 'N8N_RUNNERS_BROKER_PORT=5681', 'n8n', 'n8n', 'execute', `--id=${workflow.id}`, '--rawOutput'], { cwd: root, encoding: 'utf8', timeout: 180000, maxBuffer: 20 * 1024 * 1024, env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
  await writeFile(resolve(directory, `${name}.log`), result.stdout + result.stderr);
  assert.equal(result.status, 0, `Inspect runtime-data/n8n-acceptance/${name}.log`);
  report.checks.push({ workflow: workflow.id, executed: true });
}
const workflows = await buildImageWorkflows();
const runId = `n8n-accept-${randomUUID()}`;
try {
  const main = structuredClone(workflows[0]);
  main.nodes.find((node) => node.name === 'Run Settings').parameters.jsCode = `return [{json:${JSON.stringify({ run_id: runId, actor: 'automated-n8n-verifier', scenario: 'normal' })}}];`;
  await execute(main, 'main');
  let state = await api(`/api/runs/${runId}`);
  assert.equal(state.snapshot.artifacts.length, 3);
  assert.equal(state.snapshot.usage.reserved_requests, 3);
  assert.ok(state.snapshot.artifacts.every((row) => row.status === 'review_pending'));
  const review = structuredClone(workflows[2]);
  review.nodes.find((node) => node.name === 'Review Settings').parameters.jsCode = `return [{json:${JSON.stringify({ run_id: runId, artifact_id: state.snapshot.artifacts[0].artifact_id, decision: 'approve', actor: 'automated-n8n-verifier', reason: 'Technical workflow acceptance only; not human quality acceptance' })}}];`;
  await execute(review, 'review');
  await api(`/api/runs/${runId}/review`, { artifact_id: state.snapshot.artifacts[1].artifact_id, decision: 'reject', actor: 'automated-n8n-verifier', reason: 'Rejection path acceptance only' });
  const output = structuredClone(workflows[3]);
  output.nodes.find((node) => node.name === 'Run Settings').parameters.jsCode = `return [{json:{run_id:${JSON.stringify(runId)}}}];`;
  await execute(output, 'export');
  state = await api(`/api/runs/${runId}`);
  assert.equal(state.snapshot.exports.length, 1);
  assert.equal(state.snapshot.exports[0].artifact_ids.length, 1);
  const exportId = state.snapshot.exports[0].export_id;
  const verified = await verifySimulationExport(resolve(root, 'runtime-data/simulation', runId, 'exports', exportId), (await loadConfig())[2]);
  assert.equal(verified.count, 1);
  const recoveryId = `n8n-recover-${randomUUID()}`;
  const initial = await api('/api/runs', { run_id: recoveryId });
  for (let index = 0; index < 2; index++) {
    const attempt = initial.snapshot.attempts[index];
    await api(`/api/runs/${recoveryId}/approve`, { attempt_id: attempt.attempt_id, actor: 'automated-n8n-verifier' });
    await api(`/api/runs/${recoveryId}/simulate`, { task_id: attempt.task_id, scenario: index === 0 ? 'download-failed' : 'response-lost' });
  }
  const recover = structuredClone(workflows[1]);
  recover.nodes.find((node) => node.name === 'Run Settings').parameters.jsCode = `return [{json:{run_id:${JSON.stringify(recoveryId)}}}];`;
  await execute(recover, 'recovery');
  const recovered = await api(`/api/runs/${recoveryId}`);
  assert.equal(recovered.snapshot.usage.reserved_requests, 2);
  assert.equal(recovered.snapshot.artifacts.length, 1);
  assert.equal(recovered.snapshot.attempts.filter((row) => row.status === 'unknown').length, 1);
  Object.assign(report, { run_id: runId, recovery_run_id: recoveryId, pending_review: state.snapshot.artifacts.filter((row) => row.status === 'review_pending').length, exported_count: verified.count, recovered_without_new_submission: true, unknown_resubmitted: false });
} finally {
  for (const name of ['image-edit-main.json', 'image-recovery.json', 'image-review.json', 'dataset-export.json']) docker(['n8n', 'n8n', 'import:workflow', `--input=/workflows/${name}`]);
}
await writeFile(resolve(directory, 'report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
