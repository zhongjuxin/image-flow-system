const fail = (code, detail = null) => ({ ok: false, code, detail });

// 视觉模型门禁与生图门禁分离：默认关闭，模型名未确认不放过，密钥只从当前终端读取。
export function evaluateVisionGate({ config, env = process.env } = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return fail('VISION_CONFIG_REQUIRED');
  if (config.approved !== true) return fail('VISION_DISABLED');
  let base; try { base = new URL(config.baseUrl); } catch { return fail('INVALID_API_BASE'); }
  if (base.protocol !== 'https:' || base.username || base.password || base.port || base.search || base.hash) return fail('INVALID_API_BASE');
  const hosts = Array.isArray(config.allowedHosts) ? config.allowedHosts : [];
  if (!hosts.includes(base.hostname)) return fail('ALLOWED_HOSTS_REQUIRED');
  if (typeof config.model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(config.model) || /unconfirmed|placeholder|unknown|example/i.test(config.model)) return fail('MODEL_NOT_CONFIRMED');
  if (!Number.isSafeInteger(config.maxRequests) || config.maxRequests < 1 || config.maxRequests > 500) return fail('CAP_REQUIRED');
  const key = env?.VISION_API_KEY;
  if (typeof key !== 'string' || key.length < 8 || key.length > 500 || /[\r\n]/.test(key)) return fail('API_KEY_REQUIRED');
  return { ok: true, code: null, detail: null };
}
