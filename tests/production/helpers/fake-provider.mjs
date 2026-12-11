// 测试专用的假供应商：真实 HTTP 服务，记录每一次被接受的生成请求。
// 只有通过真实网络边界测试，"接受后响应丢失"这类付费风险才会暴露。
import { createServer } from 'node:http';

export async function startFakeProvider(scenario = 'ok') {
  const state = { acceptedSubmissions: 0, queries: 0, downloads: 0, submissions: [] };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (request.method === 'POST' && url.pathname === '/generate') {
        state.submissions.push(request.headers['idempotency-key'] ?? null);
        if (scenario === 'rate_limited') {
          response.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '2' });
          return response.end(JSON.stringify({ error: 'RATE_LIMITED' }));
        }
        state.acceptedSubmissions++;
        const jobId = `job-${state.acceptedSubmissions}`;
        if (scenario === 'accepted_then_disconnect') {
          // 上游已经接受并开始执行，但客户端收不到响应。
          request.socket.destroy();
          return undefined;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        return response.end(JSON.stringify({ job_id: jobId, status: 'running' }));
      }
      if (request.method === 'GET' && url.pathname.startsWith('/jobs/')) {
        state.queries++;
        response.writeHead(200, { 'Content-Type': 'application/json' });
        return response.end(JSON.stringify({ status: 'completed', file: `/files/${url.pathname.split('/').at(-1)}` }));
      }
      if (request.method === 'GET' && url.pathname.startsWith('/files/')) {
        state.downloads++;
        if (scenario === 'download_fails_once' && state.downloads === 1) {
          response.writeHead(500, { 'Content-Type': 'application/json' });
          return response.end(JSON.stringify({ error: 'STORAGE_UNAVAILABLE' }));
        }
        response.writeHead(200, { 'Content-Type': 'image/png' });
        return response.end(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      }
      response.writeHead(404, { 'Content-Type': 'application/json' });
      return response.end('{"error":"NOT_FOUND"}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
