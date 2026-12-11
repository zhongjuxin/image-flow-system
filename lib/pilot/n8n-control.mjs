// n8n 只调用批次级控制接口，不遍历图片、不接收图片二进制。
// 该模块只构造可审计请求；真实 HTTP 入口由 pilot server 提供，默认仍为 simulation_only。
export const PILOT_CONTROL_ACTIONS = ['start', 'pause', 'status', 'export'];
export function buildControlRequest({ baseUrl = 'http://127.0.0.1:3210', runId, action, idempotencyKey = null }) {
  if (!/^https?:\/\//.test(baseUrl) || typeof runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(runId)) throw new Error('INVALID_CONTROL_REQUEST');
  if (!PILOT_CONTROL_ACTIONS.includes(action)) throw new Error('INVALID_CONTROL_ACTION');
  const method = action === 'status' ? 'GET' : 'POST';
  return { method, url: `${baseUrl.replace(/\/+$/, '')}/api/pilot/runs/${runId}${action === 'status' ? '' : `/${action}`}`, headers: method === 'POST' ? { 'X-Image-Workflow': 'local-v1', ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) } : {}, mode: 'simulation_only', api_call_permitted: false };
}
