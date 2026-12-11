import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';

const module = await import('../lib/local-server.mjs').catch(() => ({}));
async function setup(t) {
  assert.equal(typeof module.createLocalServer, 'function', '缺少本地工作流服务');
  const server = module.createLocalServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const request = (path, data, headers = {}) => fetch(`${url}${path}`, data === undefined ? { headers } : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Image-Workflow': 'local-v1', ...headers }, body: JSON.stringify(data) });
  return { request, url };
}

test('本地页面与健康检查可访问，阻止跨站、未知 Host 和未标记写入', async (t) => {
  const { request, url } = await setup(t);
  const health = await request('/health');
  assert.equal(health.status, 200);
  assert.equal((await health.json()).api_call_permitted, false);
  const page = await request('/');
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('Image Workflow'));
  assert.ok(page.headers.get('content-security-policy'));
  assert.equal((await request('/api/runs', {}, { Origin: 'https://evil.invalid' })).status, 403);
  assert.equal((await fetch(`${url}/api/runs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  const hostileHost = await new Promise((resolve, reject) => {
    const req = httpRequest(`${url}/health`, { headers: { Host: 'evil.invalid' } }, (response) => { response.resume(); response.on('end', () => resolve(response.statusCode)); });
    req.on('error', reject); req.end();
  });
  assert.equal(hostileHost, 403);
  assert.equal((await request('/api/runs', { run_id: '../escape' })).status, 400);
  assert.equal((await request('/api/runs', { run_id: 'test-valid', api_url: 'https://example.invalid' })).status, 400);
});

test('HTTP 全流程支持批准、模拟、逐图审核和导出，重提不重复生成', async (t) => {
  const { request } = await setup(t);
  const id = `http-test-${randomUUID()}`;
  let response = await request('/api/runs', { run_id: id });
  assert.equal(response.status, 201);
  const initial = await response.json();
  assert.equal(initial.snapshot.attempts.length, 3);
  const attempt = initial.snapshot.attempts[0];
  assert.equal((await request(`/api/runs/${id}/approve`, { attempt_id: attempt.attempt_id, actor: 'http-tester' })).status, 200);
  response = await request(`/api/runs/${id}/simulate`, { task_id: attempt.task_id, scenario: 'download-failed' });
  assert.equal(response.status, 200);
  assert.equal((await request(`/api/runs/${id}/resume`, {})).status, 200);
  assert.equal((await request(`/api/runs/${id}/simulate`, { task_id: attempt.task_id, scenario: 'normal' })).status, 409);
  const state = await (await request(`/api/runs/${id}`)).json();
  const artifact = state.snapshot.artifacts[0];
  const preview = await request(`/api/runs/${id}/artifacts/${artifact.artifact_id}/image`);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('content-type'), 'image/png');
  response = await request(`/api/runs/${id}/review`, { artifact_id: artifact.artifact_id, decision: 'approve', actor: 'http-reviewer', reason: 'fixture only' });
  assert.equal(response.status, 200);
  response = await request(`/api/runs/${id}/export`, {});
  assert.equal(response.status, 200);
  const exported = await response.json();
  assert.equal(exported.count, 1);
  assert.equal(exported.training_eligible, false);
  assert.match(exported.display_directory, /^runtime-data\/simulation\//);
  assert.equal((await request(`/api/runs/${id}/export`, { mode: 'production' })).status, 400);
  assert.equal((await request(`/api/runs/${id}/artifacts/not-real/image`)).status, 404);
});

test('并发读取原图与结果预览不会互相争用运行锁', async (t) => {
  const { request } = await setup(t);
  const id = `http-preview-${randomUUID()}`;
  const initial = await (await request('/api/runs', { run_id: id })).json();
  for (const attempt of initial.snapshot.attempts) {
    await request(`/api/runs/${id}/approve`, { attempt_id: attempt.attempt_id, actor: 'http-tester' });
    await request(`/api/runs/${id}/simulate`, { task_id: attempt.task_id, scenario: 'normal' });
  }
  const state = await (await request(`/api/runs/${id}`)).json();
  const paths = state.snapshot.artifacts.flatMap((artifact) => [`/api/runs/${id}/artifacts/${artifact.artifact_id}/source`, `/api/runs/${id}/artifacts/${artifact.artifact_id}/image`]);
  const responses = await Promise.all(paths.map((path) => request(path)));
  assert.deepEqual(responses.map((response) => response.status), paths.map(() => 200));
  for (const response of responses) assert.equal(response.headers.get('content-type'), 'image/png');
});

test('existing loopback service exposes Pilot UI and routes with original write guards', async (t) => {
  const { request } = await setup(t);
  const page = await request('/pilot.html'); assert.equal(page.status, 200); assert.match(await page.text(), /本地生产工作台/);
  const id = `integrated-${randomUUID()}`;
  const created = await request('/api/pilot/runs', { run_id: id, count: 2, concurrency: 2 }); assert.equal(created.status, 201);
  const status = await request(`/api/pilot/runs/${id}`); assert.equal(status.status, 200); assert.equal((await status.json()).stats.tasks, 2);
  assert.equal((await request('/api/pilot/runs', { run_id: id, count: 2, concurrency: 2 }, { Origin: 'https://evil.invalid' })).status, 403);
});

test('不存在的运行返回 404，过大或损坏请求被拒绝', async (t) => {
  const { request, url } = await setup(t);
  assert.equal((await request('/api/runs/does-not-exist')).status, 404);
  assert.equal((await fetch(`${url}/api/runs`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Image-Workflow': 'local-v1' }, body: '{' })).status, 400);
  assert.equal((await request('/api/runs', { run_id: 'x'.repeat(70000) })).status, 413);
  assert.equal((await request('/api/runs', { run_id: 'http-too-many', constructor: {} })).status, 400);
});
