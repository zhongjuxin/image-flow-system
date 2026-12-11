import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPilotServer } from '../../lib/pilot/server.mjs';
import { PilotService, createPilot } from '../../lib/pilot/service.mjs';

async function waitStopped(request, id) {
  for (let i = 0; i < 100; i++) { const status = await (await request(`/api/pilot/runs/${id}`)).json(); if (!status.active) return status; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error('RUN_DID_NOT_STOP');
}

async function start(t) {
  const service = new PilotService(); const server = createPilotServer({ service });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => { await service.stop(); await new Promise((r) => server.close(r)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, data, headers = {}) => fetch(base + path, data === undefined ? { headers } : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Image-Workflow': 'local-v1', ...headers }, body: JSON.stringify(data) });
  return { base, request };
}

test('pilot UI, pagination, review and export work over loopback without external calls', async (t) => {
  const { request } = await start(t);
  const home = await request('/'); assert.equal(home.status, 200); const html = await home.text(); assert.match(html, /本地生产工作台/); assert.match(html, /id="attempts"/); assert.match(html, /id="max-requests"/); assert.match(html, /id="attempt-next"/);
  const id = `http-${randomUUID()}`;
  const created = await request('/api/pilot/runs', { run_id: id, count: 6, concurrency: 2 }); assert.equal(created.status, 201);
  const begun = await request(`/api/pilot/runs/${id}/start`, {}); assert.equal(begun.status, 202);
  let status;
  for (let i = 0; i < 60; i++) {
    status = await (await request(`/api/pilot/runs/${id}`)).json();
    if (!status.active) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(status.stats.stored, 6); assert.equal(status.api_call_permitted, false);
  const page = await (await request(`/api/pilot/runs/${id}/artifacts?limit=2`)).json(); assert.equal(page.items.length, 2);
  const item = page.items[0];
  assert.equal((await request(`/api/pilot/runs/${id}/artifacts/${item.artifact_id}/target`)).status, 200);
  const reviewed = await request(`/api/pilot/runs/${id}/reviews`, { artifactId: item.artifact_id, revision: item.revision, decision: 'approve', actor: 'local-owner', reason: 'fixture acceptance only', operationId: randomUUID() });
  assert.equal(reviewed.status, 200);
  const exported = await request(`/api/pilot/runs/${id}/export`, {}); assert.equal(exported.status, 200);
  const result = await exported.json(); assert.equal(result.count, 1); assert.equal(result.training_eligible, false);
  const pkg = await request(`/api/pilot/runs/${id}/exports/${result.export_id}`); assert.equal(pkg.status, 200); assert.equal((await pkg.json()).state, 'completed');
});

test('P5 batch overview exposes all 19 frozen runs without external calls', async (t) => {
  const { request } = await start(t);
  const response = await request('/api/pilot/p5/batch'); assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.count, 19); assert.equal(body.entries.length, 19);
  assert.equal(body.batch_permitted, false); assert.equal(body.training_eligible, false);
  assert.equal(body.entries[0].run_id, 'p5-gen-bolt-loose-220-a');
  assert.match(body.entries[0].source_url, /^\/api\/pilot\/runs\/p5-gen-bolt-loose-220-a\/single\/source$/);
  assert.match(body.entries[0].target_url, /\/artifacts\/[A-Za-z0-9_-]+\/target$/);
  assert.equal(body.entries.filter((row) => row.reviewed).length, 19);
});

test('P2 HTTP reconciles unknown, creates a new attempt, re-reviews and invalidates revoked exports', async (t) => {
  const { request } = await start(t); const id = `p2-http-${randomUUID()}`;
  await createPilot({ runId: id, count: 1, concurrency: 1, scenario: 'accepted_then_disconnect', maxRequests: 3 });
  await request(`/api/pilot/runs/${id}/start`, {}); await waitStopped(request, id);
  const attempts = await request(`/api/pilot/runs/${id}/attempts?state=unknown`); assert.equal(attempts.status, 200);
  const a = (await attempts.json()).items[0];
  const input = { attemptId: a.attempt_id, conclusion: 'accepted', expectedState: 'unknown', actor: 'owner', reason: 'fixture audit', evidenceRef: 'local-fixture-001', operationId: randomUUID(), providerJob: { providerJobId: `fake-${a.attempt_id}`, attemptId: a.attempt_id, idempotencyKey: a.idempotencyKey, status: 'completed' } };
  assert.equal((await request(`/api/pilot/runs/${id}/reconcile`, { ...input, providerJob: { ...input.providerJob, url: 'https://example.invalid' } })).status, 400);
  assert.equal((await request(`/api/pilot/runs/${id}/reconcile`, input)).status, 200);
  await request(`/api/pilot/runs/${id}/start`, {}); const status = await waitStopped(request, id); assert.equal(status.stats.requestCount, 1); assert.equal(status.stats.stored, 1);
  const row = (await (await request(`/api/pilot/runs/${id}/artifacts`)).json()).items[0];
  const review = (revision, decision) => request(`/api/pilot/runs/${id}/reviews`, { artifactId: row.artifact_id, revision, decision, actor: 'owner', reason: 'fixture review', operationId: randomUUID() });
  assert.equal((await review(1, 'approve')).status, 200);
  const pkg = await (await request(`/api/pilot/runs/${id}/export`, {})).json();
  assert.equal((await request(`/api/pilot/runs/${id}/exports/${pkg.export_id}/verify`, {})).status, 200);
  assert.equal((await review(2, 'revoke')).status, 200);
  assert.equal((await request(`/api/pilot/runs/${id}/exports/${pkg.export_id}/verify`, {})).status, 400);
  assert.equal((await request(`/api/pilot/runs/${id}/exports/${pkg.export_id}/recover`, {})).status, 400);
  assert.equal((await review(3, 'approve')).status, 200); assert.equal((await review(4, 'redo')).status, 200);
  const redo = await request(`/api/pilot/runs/${id}/redo`, { taskId: row.task_id, instruction: 'New background', actor: 'owner', reason: 'explicit retry', operationId: randomUUID() });
  assert.equal(redo.status, 200); assert.equal((await redo.json()).attempt_no, 2);
  assert.equal((await (await request(`/api/pilot/runs/${id}/reconciliations`)).json()).items.length, 1);
});

test('pilot HTTP rejects cross-site writes, extra provider fields and real mode', async (t) => {
  const { request, base } = await start(t);
  const id = `safety-${randomUUID()}`;
  assert.equal((await request('/api/pilot/runs', { run_id: id, count: 2, concurrency: 2 }, { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await fetch(base + '/api/pilot/runs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await request('/api/pilot/runs', { run_id: id, count: 2, concurrency: 2, provider: 'real' })).status, 400);
  assert.equal((await request('/api/pilot/runs', { run_id: '../escape', count: 2, concurrency: 2 })).status, 400);
  assert.equal((await request('/api/pilot/runs', { run_id: id, count: 2, concurrency: 2, api_key: 'must-not-be-reflected' })).status, 400);
  const error = await request('/api/pilot/runs/missing-run'); assert.equal(error.status, 404);
});
