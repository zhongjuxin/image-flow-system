// 只读模型可见性检查：GET /v1/models，不提交图片、不生成。
// 用途是在不产生生图费用的前提下判断 key 是否真的能看到目标模型。
function utf8(buffer) { return Buffer.from(buffer ?? '').toString('utf8'); }

export async function checkModelVisibility({ config, apiKey, transport }) {
  const base = new URL(config.baseUrl);
  const endpoint = `${base.origin}${base.pathname.replace(/\/+$/, '')}/models`;
  const response = await transport.getJson(endpoint, { accept: 'application/json', apiKey });
  if (response.status !== 200) {
    // 列表接口被拒只能说明该接口不可用；不能据此判定凭据无效或已计费。
    const inconclusive = response.status === 401 || response.status === 403 || response.status === 404 || response.status === 405 || response.status === 501;
    return { visible: null, code: inconclusive ? 'MODEL_LIST_UNSUPPORTED' : 'MODEL_LIST_UNAVAILABLE', verdict: 'INCONCLUSIVE', diagnosis: inconclusive ? 'LIST_ENDPOINT_NOT_AUTHORIZED' : 'LIST_ENDPOINT_FAILED', http_status: response.status, generation_requests: 0, api_key_exposed: false };
  }
  let ids;
  try {
    const body = JSON.parse(utf8(response.bytes));
    const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : null;
    if (!list) return { visible: null, code: 'MODEL_LIST_UNAVAILABLE', http_status: response.status, generation_requests: 0, api_key_exposed: false };
    ids = list.map((item) => typeof item === 'string' ? item : item?.id).filter((id) => typeof id === 'string');
  } catch { return { visible: null, code: 'MODEL_LIST_UNAVAILABLE', http_status: response.status, generation_requests: 0, api_key_exposed: false }; }
  return { visible: ids.includes(config.model), model: config.model, model_count: ids.length, generation_requests: 0, api_key_exposed: false };
}
