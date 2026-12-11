import { inspectPng } from '../../files.mjs';
import { imageLimits } from '../tasks.mjs';
import { withProviderControl } from '../real-probe.mjs';
import { retryAfterMs } from '../providers/images-protocol.mjs';

function fail(code) { const error = new Error(code); error.code = code; return error; }
function validateMessages(messages) {
  if (!Array.isArray(messages) || messages.length > 8) throw fail('INVALID_VISION_MESSAGE');
  let images = 0;
  for (const message of messages) {
    if (!message || !['system', 'user', 'assistant'].includes(message.role)) throw fail('INVALID_VISION_MESSAGE');
    if (typeof message.content === 'string') { if (message.content.length > 20000) throw fail('INVALID_VISION_MESSAGE'); continue; }
    if (!Array.isArray(message.content) || message.content.length > 10) throw fail('INVALID_VISION_MESSAGE');
    for (const part of message.content) {
      if (part.type === 'text' && typeof part.text === 'string' && part.text.length <= 20000) continue;
      if (part.type !== 'image_url' || typeof part.image_url?.url !== 'string') throw fail('INVALID_VISION_MESSAGE');
      if (++images > 2) throw fail('TOO_MANY_VISION_IMAGES');
      const encoded = part.image_url.url;
      if (!encoded.startsWith('data:image/png;base64,') || encoded.length > 4 * Math.ceil(imageLimits.max_input_bytes / 3) + 22) throw fail('INVALID_VISION_MESSAGE');
      try { inspectPng(Buffer.from(encoded.slice(22), 'base64'), imageLimits); } catch { throw fail('INVALID_VISION_MESSAGE'); }
    }
  }
}

export function createVisionClient({ baseUrl, model, apiKey, transport, controlHome = null }) {
  let url; try { url = new URL(baseUrl); } catch { throw fail('INVALID_API_BASE'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) throw fail('INVALID_API_BASE');
  if (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(model)) throw fail('MODEL_REQUIRED');
  if (typeof apiKey !== 'string' || !apiKey || /[\r\n]/.test(apiKey)) throw fail('API_KEY_REQUIRED');
  if (!transport || typeof transport.post !== 'function') throw fail('TRANSPORT_REQUIRED');
  const endpoint = `${url.href.replace(/\/+$/, '')}/chat/completions`;
  return {
    async complete({ messages, maxTokens = 1024, model: requestedModel = model, onResponse = () => {} }) {
      if (requestedModel !== model) throw fail('VISION_MODEL_CONFLICT');
      if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 4096) throw fail('INVALID_MAX_TOKENS');
      validateMessages(messages);
      const body = Buffer.from(JSON.stringify({ model, messages, max_tokens: maxTokens, temperature: 0, stream: false }));
      if (body.length > imageLimits.max_input_bytes + 65536) throw fail('VISION_PAYLOAD_TOO_LARGE');
      let response; const started = Date.now();
      const submit = async (control = null) => { const value = await transport.post(endpoint, { body, contentType: 'application/json', apiKey }); const delay = retryAfterMs(value.headers?.['retry-after']); if (control && delay !== null) control.cooldown({ retryAfterMs: delay }); return value; };
      try { response = controlHome ? await withProviderControl({ home: controlHome, baseUrl, action: submit }) : await submit(); }
      catch { throw fail('VISION_REQUEST_FAILED'); }
      if (response.status === 401 || response.status === 403) throw fail('AUTHENTICATION_REJECTED');
      if (response.status === 429) throw fail('RATE_LIMITED');
      if (response.status !== 200) throw fail('VISION_HTTP_FAILED');
      if (!/^application\/json(?:;|$)/i.test(response.headers?.['content-type'] ?? '') || !Buffer.isBuffer(response.bytes) || response.bytes.length > 1024 * 1024) throw fail('INVALID_RESPONSE');
      let parsed; try { parsed = JSON.parse(response.bytes.toString('utf8')); } catch { throw fail('INVALID_RESPONSE'); }
      const choice = parsed?.choices?.[0];
      if (choice?.finish_reason && choice.finish_reason !== 'stop') throw fail('TRUNCATED_VISION_RESPONSE');
      const content = choice?.message?.content;
      if (typeof content !== 'string' || !content.trim() || content.length > 30000) throw fail('INVALID_RESPONSE');
      const validUsage = (value, depth = 0) => depth <= 4 && value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length <= 30 && Object.values(value).every((item) => Number.isSafeInteger(item) && item >= 0 || typeof item === 'object' && validUsage(item, depth + 1));
      if (parsed.usage != null && !validUsage(parsed.usage)) throw fail('INVALID_VISION_USAGE');
      onResponse({ usage: parsed.usage ?? null, elapsed_ms: Date.now() - started, model });
      return content;
    },
  };
}
