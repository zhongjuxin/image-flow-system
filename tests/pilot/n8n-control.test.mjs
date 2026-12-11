import test from 'node:test';
import assert from 'node:assert/strict';
import { buildControlRequest } from '../../lib/pilot/n8n-control.mjs';
import { buildPilotWorkflows, buildBatchWorkflows } from '../../scripts/build-pilot-workflows.mjs';

test('n8n controls batches only and never permits real image requests', () => {
  const start = buildControlRequest({ runId: 'pilot-run-1', action: 'start' });
  assert.equal(start.method, 'POST'); assert.match(start.url, /\/start$/); assert.equal(start.headers['X-Image-Workflow'], 'local-v1'); assert.equal(start.api_call_permitted, false);
  const status = buildControlRequest({ runId: 'pilot-run-1', action: 'status' }); assert.equal(status.method, 'GET');
  assert.throws(() => buildControlRequest({ runId: 'pilot-run-1', action: 'generate' }), /INVALID_CONTROL_ACTION/);
  for (const workflow of buildPilotWorkflows()) { assert.equal(workflow.active, false); assert.equal(workflow.nodes.some((n) => n.type === 'n8n-nodes-base.httpRequest' && /images\/(edits|generations)/.test(String(n.parameters.url))), false); }
});

test('approved batch n8n control uses async next, wait/status and explicit stopped states without images or credentials', () => {
  const flows = buildBatchWorkflows(); assert.equal(flows.length, 4);
  const execute = flows.find((flow) => flow.id === 'imageBatchExecute');
  assert.ok(execute.nodes.some((node) => node.type === 'n8n-nodes-base.wait'));
  assert.ok(execute.nodes.some((node) => node.type === 'n8n-nodes-base.if'));
  for (const flow of flows) {
    assert.equal(flow.active, false);
    const names = new Set(flow.nodes.map((node) => node.name));
    for (const [name, output] of Object.entries(flow.connections)) { assert.ok(names.has(name)); for (const connection of output.main.flat()) assert.ok(names.has(connection.node)); }
    for (const node of flow.nodes) {
      assert.equal(Object.hasOwn(node, 'credentials'), false); assert.notEqual(node.retryOnFail, true);
      if (node.type === 'n8n-nodes-base.httpRequest') { assert.ok(node.parameters.url.includes('http://image-api:3210/api/pilot/batches/')); assert.equal(/images\/(edits|generations)|chat\/completions/.test(node.parameters.url), false); }
    }
  }
  const route = execute.nodes.find((node) => node.name === 'Route Step State').parameters.jsCode;
  const run = new Function('$input', '$', route); const settings = { batchId: 'fixture', fingerprint: 'a'.repeat(64) };
  const invoke = (value) => run({ first: () => ({ json: value }) }, () => ({ first: () => ({ json: settings }) }));
  assert.equal(invoke({ ...settings, approved: true, state: 'queued' })[0].json.waiting, true);
  assert.equal(invoke({ ...settings, approved: true, state: 'ready' })[0].json.advance, true);
  assert.equal(invoke({ ...settings, approved: true, state: 'awaiting_human_review' })[0].json.advance, false);
  for (const state of ['unknown', 'blocked', 'paused', 'needs_human']) assert.throws(() => invoke({ ...settings, approved: true, state }), /BATCH_NEEDS_HUMAN_OR_PAUSED/);
});
