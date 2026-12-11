import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
const module = await import('../scripts/build-image-workflows.mjs').catch(() => ({}));

test('主流程、恢复、审核和导出工作流只调用固定本地服务，无凭据无自动重试', async () => {
  assert.equal(typeof module.buildImageWorkflows, 'function', '缺少完整画布工作流生成器');
  const workflows = await module.buildImageWorkflows();
  assert.equal(workflows.length, 4);
  for (const workflow of workflows) {
    assert.ok(workflow.id && workflow.name);
    assert.equal(workflow.active, false);
    const names = new Set(workflow.nodes.map((node) => node.name));
    for (const node of workflow.nodes) {
      assert.equal(Object.hasOwn(node, 'credentials'), false);
      assert.equal(node.retryOnFail, undefined);
      if (node.type === 'n8n-nodes-base.httpRequest') {
        assert.ok(node.parameters.url.includes('http://image-api:3210/api/runs'));
        assert.equal(node.parameters.options.redirect.redirect.followRedirects, false);
        assert.equal(node.parameters.options.timeout, 30000);
        assert.equal(node.parameters.options.batching.batch.batchSize, 1);
      }
      if (node.type === 'n8n-nodes-base.code') new vm.Script(`(function(){${node.parameters.jsCode}})()`);
    }
    for (const [from, outputs] of Object.entries(workflow.connections)) {
      assert.ok(names.has(from));
      for (const link of outputs.main.flat()) assert.ok(names.has(link.node));
    }
  }
});

test('审核默认拒绝空决定，不会把点击运行等同于质量审核通过', async () => {
  assert.equal(typeof module.buildImageWorkflows, 'function', '缺少完整画布工作流生成器');
  const review = (await module.buildImageWorkflows()).find((workflow) => workflow.id === 'imageReviewLocal03');
  const node = review.nodes.find((entry) => entry.name === 'Validate Review Decision');
  assert.throws(() => vm.runInNewContext(`(function(){${node.parameters.jsCode}})()`, { $input: { first: () => ({ json: { run_id: 'local-n8n-pilot', artifact_id: '', decision: '', actor: 'local-reviewer', reason: '' } }) } }), /REVIEW_INPUT_REQUIRED/);
});
