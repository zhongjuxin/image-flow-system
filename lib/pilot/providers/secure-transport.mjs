import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request as httpsRequest } from 'node:https';
import { inspectPng } from '../../files.mjs';
import { imageLimits } from '../tasks.mjs';

const DEFAULT_MAX_BYTES = imageLimits.max_input_bytes;
const DEFAULT_MAX_REDIRECTS = 3;

function fail(code) { throw new Error(code); }
function hostAllowed(hostname, allowedHosts) {
  const host = hostname.toLowerCase();
  return Array.isArray(allowedHosts) && allowedHosts.some((candidate) => String(candidate).toLowerCase() === host);
}
function unsafeIpv4(value) {
  const parts = value.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b, c] = parts;
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 0 && c === 0) || (a === 192 && b === 0 && c === 2) || (a === 192 && b === 88 && c === 99) || (a === 198 && b >= 18 && b <= 19) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) || (a === 192 && b === 168);
}
function unsafeIpv6(value) {
  let host; try { host = new URL(`https://[${value}]/`).hostname.slice(1, -1); } catch { return true; }
  // 只接受原生全球单播；映射、隧道和特殊用途前缀保守拒绝。
  return !/^[23][0-9a-f]{3}:/.test(host) || /^200[12]:/.test(host) || host.startsWith('3fff:');
}
function unsafeAddress(address, family = isIP(address)) {
  if (isIP(address) !== family) return true;
  if (family === 4) return unsafeIpv4(address);
  if (family === 6) return unsafeIpv6(address);
  return true;
}

export async function resolvePublicTarget(input, { allowedHosts = [], lookup = dnsLookup, timeoutMs = 30000 } = {}) {
  let url;
  try { url = new URL(input); } catch { fail('INVALID_DOWNLOAD_URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !hostAllowed(url.hostname, allowedHosts)) fail('URL_NOT_ALLOWED');
  if (isIP(url.hostname)) fail('UNSAFE_ADDRESS');
  let answers; let timer;
  try { answers = await Promise.race([lookup(url.hostname, { all: true, verbatim: true }), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('DNS_TIMEOUT')), timeoutMs); })]); }
  catch (error) { fail(error.message === 'DNS_TIMEOUT' ? 'DNS_TIMEOUT' : 'DNS_LOOKUP_FAILED'); }
  finally { clearTimeout(timer); }
  if (!Array.isArray(answers) || !answers.length || answers.some((answer) => unsafeAddress(answer.address, answer.family))) fail('UNSAFE_ADDRESS');
  return { url, hostname: url.hostname, address: answers[0].address, family: answers[0].family };
}

export function createHttpsExchange({ request = httpsRequest } = {}) {
  return ({ url, address, family, hostname, servername, headers = {}, method = 'GET', body = null, maxBytes = DEFAULT_MAX_BYTES, timeoutMs = 30000 }) => new Promise((resolve, reject) => {
    let req; let response; let finished = false;
    const controller = new AbortController();
    const finish = (error, value) => { if (finished) return; finished = true; clearTimeout(timer); if (error) reject(new Error(error)); else resolve(value); };
    const stop = (code) => { finish(code); controller.abort(); response?.destroy(); req?.destroy(new Error(code)); };
    const timer = setTimeout(() => stop('HTTP_TIMEOUT'), timeoutMs);
    try {
      const target = new URL(url);
      if (target.protocol !== 'https:' || target.hostname !== hostname || servername !== hostname || unsafeAddress(address, family)) return finish('UNSAFE_TARGET');
      req = request({ protocol: 'https:', hostname, port: 443, path: `${target.pathname}${target.search}`, method, headers, servername, rejectUnauthorized: true, agent: false, signal: controller.signal,
        lookup: (_host, options, callback) => options?.all ? callback(null, [{ address, family }]) : callback(null, address, family),
      }, (incoming) => {
        response = incoming; const chunks = []; let length = 0;
        incoming.on('error', () => finish('HTTP_RESPONSE_FAILED')); incoming.on('aborted', () => finish('HTTP_RESPONSE_FAILED'));
        incoming.on('close', () => { if (!incoming.complete && !finished) finish('HTTP_RESPONSE_FAILED'); });
        if (Number(incoming.headers['content-length'] ?? 0) > maxBytes) { stop('RESPONSE_TOO_LARGE'); return; }
        incoming.on('data', (chunk) => { if (finished) return; length += chunk.length; if (length > maxBytes) { stop('RESPONSE_TOO_LARGE'); return; } chunks.push(chunk); });
        incoming.on('end', () => finish(null, { status: incoming.statusCode, headers: incoming.headers, bytes: Buffer.concat(chunks) }));
      });
      req.on('error', () => finish(controller.signal.aborted ? 'HTTP_TIMEOUT' : 'HTTP_REQUEST_FAILED')); req.end(body);
    } catch { finish('HTTP_REQUEST_FAILED'); }
  });
}

export class SecureHttpsTransport {
  constructor({ allowedHosts = [], lookup = dnsLookup, exchange = createHttpsExchange(), maxBytes = DEFAULT_MAX_BYTES, maxRedirects = DEFAULT_MAX_REDIRECTS, timeoutMs = 30000 } = {}) {
    if (typeof exchange !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 600000) fail('INVALID_TRANSPORT');
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > DEFAULT_MAX_BYTES) fail('INVALID_MAX_BYTES');
    if (!Number.isSafeInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 5) fail('INVALID_REDIRECT_LIMIT');
    this.allowedHosts = allowedHosts; this.lookup = lookup; this.exchange = exchange; this.maxBytes = maxBytes; this.maxRedirects = maxRedirects; this.timeoutMs = timeoutMs;
  }
  async checkTarget(input) {
    const target = await resolvePublicTarget(input, { allowedHosts: this.allowedHosts, lookup: this.lookup, timeoutMs: this.timeoutMs });
    return { hostname: target.hostname, address: target.address, family: target.family };
  }
  async post(input, { body, contentType, apiKey }) {
    if (!Buffer.isBuffer(body) || body.length > imageLimits.max_input_bytes + 65536 || typeof contentType !== 'string' || /[\r\n]/.test(contentType) || typeof apiKey !== 'string' || !apiKey || /[\r\n]/.test(apiKey)) fail('INVALID_SUBMIT_REQUEST');
    let target;
    try { target = await resolvePublicTarget(input, { allowedHosts: this.allowedHosts, lookup: this.lookup, timeoutMs: this.timeoutMs }); }
    catch (error) { throw Object.assign(error, { acceptance: 'not_accepted', request_sent: false }); }
    const response = await this.exchange({ url: target.url.href, hostname: target.hostname, servername: target.hostname, address: target.address, family: target.family, method: 'POST', body, headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json', 'user-agent': 'image-workflow-pilot/0.3.0', 'content-type': contentType, 'content-length': String(body.length) }, maxBytes: 15 * 1024 * 1024, timeoutMs: this.timeoutMs });
    if (response.bytes?.length > 15 * 1024 * 1024) fail('RESPONSE_TOO_LARGE');
    if (response.status >= 300 && response.status < 400) fail('SUBMIT_REDIRECT_BLOCKED');
    return response;
  }
  async getJson(input, { accept = 'application/json', apiKey = null } = {}) {
    if (apiKey !== null && (typeof apiKey !== 'string' || !apiKey || /[\r\n]/.test(apiKey))) fail('INVALID_SUBMIT_REQUEST');
    const target = await resolvePublicTarget(input, { allowedHosts: this.allowedHosts, lookup: this.lookup, timeoutMs: this.timeoutMs });
    const response = await this.exchange({ url: target.url.href, hostname: target.hostname, servername: target.hostname, address: target.address, family: target.family, method: 'GET', headers: { accept, ...(apiKey === null ? {} : { authorization: `Bearer ${apiKey}` }) }, maxBytes: 1024 * 1024, timeoutMs: this.timeoutMs });
    if (response.status >= 300 && response.status < 400) fail('REDIRECT_BLOCKED');
    return response;
  }
  async download(input) {
    let current = input;
    for (let redirects = 0; redirects <= this.maxRedirects; redirects++) {
      const target = await resolvePublicTarget(current, { allowedHosts: this.allowedHosts, lookup: this.lookup, timeoutMs: this.timeoutMs });
      const response = await this.exchange({ url: target.url.href, address: target.address, hostname: target.hostname, servername: target.hostname, family: target.family, headers: {}, maxBytes: this.maxBytes, timeoutMs: this.timeoutMs });
      const status = Number(response?.status);
      if (status >= 300 && status < 400 && response?.headers?.location) {
        if (redirects === this.maxRedirects) fail('REDIRECT_LIMIT');
        current = new URL(response.headers.location, target.url).href;
        continue;
      }
      if (status !== 200) fail(`DOWNLOAD_HTTP_${Number.isInteger(status) ? status : 'INVALID'}`);
      const bytes = Buffer.isBuffer(response.bytes) ? response.bytes : Buffer.from(response.bytes ?? '');
      if (bytes.length > this.maxBytes) fail('RESPONSE_TOO_LARGE');
      const contentType = String(response.headers?.['content-type'] ?? '').split(';', 1)[0].toLowerCase();
      if (contentType && contentType !== 'image/png') fail('INVALID_IMAGE_TYPE');
      try { inspectPng(bytes, imageLimits); } catch { fail('INVALID_IMAGE'); }
      return bytes;
    }
    fail('REDIRECT_LIMIT');
  }
}
