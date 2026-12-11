const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const fail = (code, detail = null) => ({ ok: false, code, detail });

// 真实调用门禁：本地批准文件 + 确认过的模型/域名 + 请求数硬上限 + 当前终端密钥。
// 与 config/offline-limits.json 的 real_api_enabled 分离，后者保持 false。
export function evaluateProductionGate({ config, env = process.env } = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return fail('PROVIDER_CONFIG_REQUIRED');
  if (config.approved !== true) return fail('REAL_API_DISABLED', 'provider config is not approved');
  let base; try { base = new URL(config.baseUrl); } catch { return fail('INVALID_API_BASE'); }
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) return fail('INVALID_API_BASE');
  const hosts = Array.isArray(config.allowedHosts) ? config.allowedHosts : [];
  if (!hosts.length || hosts.some((host) => typeof host !== 'string' || !/^[a-z0-9.-]{1,253}$/i.test(host))) return fail('ALLOWED_HOSTS_REQUIRED');
  if (!hosts.includes(base.hostname)) return fail('ALLOWED_HOSTS_REQUIRED', 'base URL host must be allowlisted');
  if (typeof config.model !== 'string' || !MODEL.test(config.model) || /unconfirmed|placeholder|unknown|example/i.test(config.model)) return fail('MODEL_NOT_CONFIRMED');
  if (!Number.isSafeInteger(config.maxRequests) || config.maxRequests < 1 || config.maxRequests > 10) return fail('REQUEST_CAP_REQUIRED', 'first round allows 1-10 requests');
  if (config.budgetMode !== 'request_count') return fail('REQUEST_CAP_REQUIRED', 'budgetMode must be request_count when no money cap is set');
  if (config.priceMicros != null) {
    if (!Number.isSafeInteger(config.priceMicros) || config.priceMicros < 1) return fail('PRICE_NOT_CONFIRMED');
    if (typeof config.currency !== 'string' || !/^[A-Z]{3}$/.test(config.currency)) return fail('PRICE_NOT_CONFIRMED');
    if (typeof config.priceSource !== 'string' || !config.priceSource.trim()) return fail('PRICE_NOT_CONFIRMED');
  }
  const key = env?.IMAGE_API_KEY;
  if (typeof key !== 'string' || key.length < 8 || key.length > 500 || /[\r\n]/.test(key)) return fail('API_KEY_REQUIRED');
  return { ok: true, code: null, detail: null };
}

export function publicProviderConfig(config) {
  if (!config || typeof config !== 'object') throw new Error('PROVIDER_CONFIG_REQUIRED');
  return { baseUrl: config.baseUrl, model: config.model, allowedHosts: [...config.allowedHosts], maxRequests: config.maxRequests, budgetMode: config.budgetMode, user_declared_retention: config.user_declared_retention ?? null, retention_verified: config.retention_verified === true, api_key_present: true, api_key_exposed: false };
}
