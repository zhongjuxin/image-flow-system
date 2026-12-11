import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildRehearsalWorkflow } from '../../scripts/build-rehearsal-workflow.mjs';
import { PilotService } from '../../lib/pilot/service.mjs';
import { createPilotServer } from '../../lib/pilot/server.mjs';

const complete = (value) => new Function('$input', buildRehearsalWorkflow().nodes.find((node) => node.id === 'check').parameters.jsCode)({ first: () => ({ json: value }) });
test('rehearsal is manual, local-only, inactive and cannot submit provider images or approve data', () => {
  const flow = buildRehearsalWorkflow(); assert.equal(flow.active, false);
  assert.equal(flow.nodes[0].type, 'n8n-nodes-base.manualTrigger'); assert.equal(flow.nodes.filter((node) => node.type === 'n8n-nodes-base.wait').length, 1);
  const allowed = ['http://image-api:3210/api/pilot/runs', 'http://image-api:3210/api/pilot/runs/n8n-rehearsal-local-v1/start', 'http://image-api:3210/api/pilot/runs/n8n-rehearsal-local-v1'];
  for (const node of flow.nodes) {
    assert.equal(Object.hasOwn(node, 'credentials'), false); assert.notEqual(node.retryOnFail, true);
    if (node.type === 'n8n-nodes-base.httpRequest') { assert.ok(allowed.includes(node.parameters.url)); assert.equal(node.parameters.options.redirect.redirect.followRedirects, false); }
  }
  const request = JSON.parse(flow.nodes.find((node) => node.id === 'create').parameters.jsonBody); assert.deepEqual(request, { run_id: 'n8n-rehearsal-local-v1', count: 1, concurrency: 1, max_requests: 1 });
  assert.throws(() => complete({ stats: { mode: 'production', tasks: 1, stored: 1, requestCount: 1 }, active: false }), /LOCAL_REHEARSAL_NOT_COMPLETE/);
});
test('local rehearsal HTTP chain completes a fixture and replay never increases its simulated count', async (t) => {
  const service = new PilotService({ env: {}, transport: { post: () => { throw Error('PROVIDER_MUST_NOT_BE_CALLED'); } } }); const server = createPilotServer({ service });
  await new Promise((done) => server.listen(0, '127.0.0.1', done)); t.after(async () => { await service.stop(); await new Promise((done) => server.close(done)); });
  const base = `http://127.0.0.1:${server.address().port}`; const runId = `rehearsal-test-${randomUUID()}`;
  const post = async (path, body) => { const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Image-Workflow': 'local-v1' }, body: JSON.stringify(body) }); assert.ok(r.ok, await r.text()); };
  let status;
  for (let round = 0; round < 2; round++) {
    await post('/api/pilot/runs', { run_id: runId, count: 1, concurrency: 1, max_requests: 1 }); await post(`/api/pilot/runs/${runId}/start`, {});
    for (let attempt = 0; attempt < 100; attempt++) { status = await service.status(runId); if (!status.active) break; await new Promise((done) => setTimeout(done, 20)); }
    const output = complete(status)[0].json; assert.equal(output.real_api_requests, 0); assert.equal(output.fixture_images, 1); assert.equal(output.simulated_requests, 1); assert.equal(output.training_eligible, false);
  }
  assert.equal(status.stats.approved, 0); assert.equal(status.exports.length, 0);
});
