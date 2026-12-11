import { inspectPng } from '../../files.mjs';
import { imageLimits } from '../tasks.mjs';
import { buildEditRequest } from './openai-images.mjs';

function validUsage(value, depth = 0) {
  if (depth > 4 || !value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 30) return false;
  return Object.values(value).every((item) => typeof item === 'number' ? Number.isSafeInteger(item) && item >= 0 : validUsage(item, depth + 1));
}
export function parseImageResponse(value) {
  if (!value || !Array.isArray(value.data) || value.data.length !== 1) throw new Error('INVALID_IMAGE_RESPONSE');
  const image = value.data[0];
  if (!image || typeof image !== 'object' || Array.isArray(image) || Object.hasOwn(image, 'b64_json') === Object.hasOwn(image, 'url')) throw new Error('INVALID_IMAGE_RESPONSE');
  const usage = value.usage ?? null;
  if (usage !== null && !validUsage(usage)) throw new Error('INVALID_USAGE');
  if (image.b64_json) {
    const encoded = image.b64_json;
    if (typeof encoded !== 'string' || !encoded.length || encoded.length % 4 || encoded.length > Math.ceil(imageLimits.max_input_bytes / 3) * 4) throw new Error('INVALID_BASE64');
    const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
    for (let index = 0; index < encoded.length - padding; index++) {
      const code = encoded.charCodeAt(index);
      if (!(code >= 65 && code <= 90 || code >= 97 && code <= 122 || code >= 48 && code <= 57 || code === 43 || code === 47)) throw new Error('INVALID_BASE64');
    }
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) throw new Error('INVALID_BASE64');
    inspectPng(bytes, imageLimits);
    return { kind: 'base64', bytes, usage };
  }
  if (typeof image.url !== 'string' || image.url.length > 8192) throw new Error('INVALID_IMAGE_URL');
  let url; try { url = new URL(image.url); } catch { throw new Error('INVALID_IMAGE_URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) throw new Error('UNSAFE_IMAGE_URL');
  return { kind: 'url', url: url.href, usage };
}
export function retryAfterMs(value, now = Date.now()) {
  if (typeof value !== 'string' || value.length > 100) return null;
  const delay = /^\d+(?:\.\d+)?$/.test(value.trim()) ? Math.ceil(Number(value) * 1000) : Date.parse(value) - now;
  return Number.isFinite(delay) && delay >= 0 && delay <= 86400000 ? delay : null;
}
function protocolError(code, retryAfter = null) { return Object.assign(new Error(code), { acceptance: 'unknown', retryAfterMs: retryAfter }); }
async function boundedResponse(response, maxBytes) {
  if (Number(response.headers.get('content-length') ?? 0) > maxBytes) { await response.body?.cancel(); throw new Error('RESPONSE_TOO_LARGE'); }
  const chunks = []; let size = 0;
  for await (const chunk of response.body ?? []) { size += chunk.length; if (size > maxBytes) throw new Error('RESPONSE_TOO_LARGE'); chunks.push(chunk); }
  return Buffer.concat(chunks);
}

export class ImagesProtocolClient {
  #baseUrl; #model; #transport;
  constructor({ baseUrl, model, transport }) { this.#baseUrl = baseUrl; this.#model = model; this.#transport = transport; }
  async submit({ attemptId, idempotencyKey, task, source, apiKey }) {
    if (typeof attemptId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(attemptId) || typeof idempotencyKey !== 'string' || !idempotencyKey) throw new Error('ATTEMPT_IDENTITY_REQUIRED');
    const request = buildEditRequest({ baseUrl: this.#baseUrl, model: this.#model, instruction: task.instruction, source });
    const encoded = new Response(request.body); const body = Buffer.from(await encoded.arrayBuffer());
    try {
      const response = await this.#transport.post(request.url, { body, contentType: encoded.headers.get('content-type'), apiKey });
      if (response.status !== 200) throw protocolError(response.status === 429 ? 'RATE_LIMITED' : 'SUBMIT_HTTP_FAILED', retryAfterMs(response.headers?.['retry-after']));
      if (!/^application\/json(?:;|$)/i.test(response.headers?.['content-type'] ?? '')) throw protocolError('INVALID_RESPONSE_TYPE');
      if (response.bytes.length > 15 * 1024 * 1024) throw protocolError('RESPONSE_TOO_LARGE');
      const parsed = parseImageResponse(JSON.parse(response.bytes.toString('utf8')));
      return { providerJobId: `sync-${attemptId}`, attemptId, idempotencyKey, status: 'completed', usage: parsed.usage, ...(parsed.kind === 'url' ? { url: parsed.url } : { b64_json: parsed.bytes.toString('base64') }) };
    } catch (error) { if (error.acceptance === 'unknown') throw error; throw protocolError('SUBMIT_RESPONSE_UNKNOWN'); }
  }
  async fetchJob(job) { if (job?.status !== 'completed') throw new Error('UNVERIFIED_ASYNC_CONTRACT'); return job; }
  async download(job) { if (job?.url) return this.#transport.download(job.url); return parseImageResponse({ data: [{ b64_json: job?.b64_json }], usage: job?.usage ?? undefined }).bytes; }
}

// 只用于本地协议联调，不接受凭据、外部域名或图片下载 URL。
export class LoopbackImagesProvider {
  mode = 'simulation_only';
  #baseUrl; #timeoutMs;
  constructor({ baseUrl, timeoutMs = 1000 } = {}) {
    let url; try { url = new URL(baseUrl); } catch { throw new Error('LOOPBACK_ONLY'); }
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.search || url.hash) throw new Error('LOOPBACK_ONLY');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 120000) throw new Error('INVALID_TIMEOUT');
    this.#baseUrl = url.href.replace(/\/+$/, ''); this.#timeoutMs = timeoutMs;
  }
  async submit({ attemptId, idempotencyKey, task, source }) {
    if (!attemptId || !idempotencyKey) throw new Error('ATTEMPT_IDENTITY_REQUIRED');
    const { body } = buildEditRequest({ baseUrl: 'https://loopback-contract.invalid/v1', model: 'local-contract-fixture', instruction: task.instruction, source });
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const response = await fetch(`${this.#baseUrl}/images/edits`, { method: 'POST', body, redirect: 'manual', signal: controller.signal });
      if (response.status !== 200) { await response.body?.cancel(); throw protocolError(response.status === 429 ? 'RATE_LIMITED' : 'SUBMIT_HTTP_FAILED', retryAfterMs(response.headers.get('retry-after'))); }
      if (!/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')) throw protocolError('INVALID_RESPONSE_TYPE');
      const parsed = parseImageResponse(JSON.parse((await boundedResponse(response, 15 * 1024 * 1024)).toString('utf8')));
      if (parsed.kind !== 'base64') throw protocolError('LOOPBACK_URL_RESULT_BLOCKED');
      return { providerJobId: `fake-${attemptId}`, attemptId, idempotencyKey, status: 'completed', b64_json: parsed.bytes.toString('base64'), usage: parsed.usage };
    } catch (error) { if (error.acceptance === 'unknown') throw error; throw protocolError(controller.signal.aborted ? 'SUBMIT_TIMEOUT' : 'SUBMIT_RESPONSE_UNKNOWN'); }
    finally { clearTimeout(timer); }
  }
  async fetchJob(job) { if (!job?.providerJobId?.startsWith('fake-') || job.status !== 'completed') throw new Error('INVALID_FAKE_JOB'); return job; }
  async download(job) { const parsed = parseImageResponse({ data: [{ b64_json: job?.b64_json }], usage: job?.usage ?? undefined }); return parsed.bytes; }
}
