import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { root } from './common.mjs';
import { buildPilotWorkflows } from './build-pilot-workflows.mjs';

const id = `n8n-pilot-${randomUUID()}`;
const directory = resolve(root, 'runtime-data/pilot-n8n-acceptance', id); await mkdir(directory, { recursive: true });
function docker(args) {
  const result = spawnSync('docker', args, { cwd: root, encoding: 'utf8', timeout: 180000, maxBuffer: 10 * 1024 * 1024, env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
  if (result.status !== 0) throw new Error(`Docker command failed; status=${result.status}`);
  return result.stdout;
}
async function api(path, body) { const r = await fetch(`http://127.0.0.1:3210${path}`, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Image-Workflow': 'local-v1' }, body: JSON.stringify(body) }); const value = await r.json(); assert.ok(r.ok, JSON.stringify(value)); return value; }
async function execute(action) {
  const flow = buildPilotWorkflows().find((f) => f.id === `pilotControl${action}`);
  flow.nodes.find((n) => n.name === 'Pilot Settings').parameters.jsCode = `return [{json:{run_id:${JSON.stringify(id)}}}];`;
  const file = resolve(directory, `${action}.json`); await writeFile(file, JSON.stringify(flow, null, 2) + '\n', { flag: 'wx' });
  docker(['cp', file, `image-workflows-n8n-1:/tmp/pilot-${action}.json`]);
  docker(['compose', '-f', 'deployment/compose.yaml', 'exec', '-T', 'n8n', 'n8n', 'import:workflow', `--input=/tmp/pilot-${action}.json`]);
  const out = docker(['compose', '-f', 'deployment/compose.yaml', 'exec', '-T', '-e', 'N8N_RUNNERS_BROKER_PORT=5681', 'n8n', 'n8n', 'execute', `--id=${flow.id}`, '--rawOutput']);
  await writeFile(resolve(directory, `${action}.log`), out, { flag: 'wx' });
}
const report = { run_id: id, mode: 'simulation_only', real_api_calls: 0, training_eligible: false, checks: [] };
await api('/api/pilot/runs', { run_id: id, count: 20, concurrency: 2 });
try {
  await execute('start'); report.checks.push('start');
  let status;
  for (let i = 0; i < 60; i++) { status = await api(`/api/pilot/runs/${id}`); if (!status.active) break; await new Promise((r) => setTimeout(r, 100)); }
  assert.equal(status.stats.stored, 20);
  await execute('status'); report.checks.push('status');
  const rows = await api(`/api/pilot/runs/${id}/artifacts?limit=2`);
  const a = rows.items[0];
  await api(`/api/pilot/runs/${id}/reviews`, { artifactId: a.artifact_id, revision: a.revision, decision: 'approve', actor: 'automated-n8n-fixture-verifier', reason: 'Control path acceptance only, not human quality review.', operationId: randomUUID() });
  await execute('export'); report.checks.push('export');
  await execute('pause'); report.checks.push('pause');
  const final = await api(`/api/pilot/runs/${id}`);
  assert.equal(final.exports[0].state, 'completed'); assert.equal(final.exports[0].count, 1); assert.equal(final.stats.requestCount, 20);
  report.stored = final.stats.stored; report.exported = final.exports[0].count; report.paused = final.stats.paused;
} finally {
  docker(['compose', '-f', 'deployment/compose.yaml', 'exec', '-T', 'n8n', 'n8n', 'import:workflow', '--separate', '--input=/workflows/pilot']);
}
await writeFile(resolve(directory, 'report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ ...report, evidence: directory }, null, 2));
