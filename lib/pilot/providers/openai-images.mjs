import { inspectPng } from '../../files.mjs';
import { imageLimits } from '../tasks.mjs';

export function buildEditRequest({ baseUrl, model, instruction, source, size = 'auto', quality = 'auto', outputFormat = 'png', responseFormatB64Json = false }) {
  let url;
  try { url = new URL(baseUrl); } catch { throw new Error('INVALID_API_BASE'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('INVALID_API_BASE');
  if (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(model)) throw new Error('INVALID_MODEL');
  if (typeof instruction !== 'string' || !instruction.trim() || instruction.length > 4000) throw new Error('INVALID_INSTRUCTION');
  if (!['1024x1024', '1536x1024', '1024x1536', 'auto'].includes(size) || !['low', 'medium', 'high', 'auto'].includes(quality) || outputFormat !== 'png') throw new Error('UNVERIFIED_PARAMETERS');
  const metadata = inspectPng(source, imageLimits);
  const body = new FormData();
  body.append('model', model); body.append('prompt', instruction); body.append('size', size); body.append('output_format', outputFormat); body.append('moderation', 'auto'); body.append('quality', quality);
  body.append('image[]', new Blob([source], { type: 'image/png' }), 'input-1.png');
  if (responseFormatB64Json) body.append('response_format', 'b64_json');
  return {
    url: `${url.href.replace(/\/+$/, '')}/images/edits`, body,
    preview: { mode: 'request_preview_only', api_call_permitted: false, method: 'POST', endpoint: `${url.origin}${url.pathname.replace(/\/+$/, '')}/images/edits`, model, fields: ['model', 'prompt', 'size', 'output_format', 'moderation', 'quality', ...(responseFormatB64Json ? ['response_format'] : []), 'image[]'], parameters: { size, quality, output_format: outputFormat, moderation: 'auto', ...(responseFormatB64Json ? { response_format: 'b64_json' } : {}) }, source_bytes: metadata.bytes, source_sha256: metadata.sha256, note: 'Offline builder only; no credentials and no HTTP request.' },
  };
}

export class OpenAIImagesProvider {
  mode = 'production_disabled';
  async submit() { throw new Error('REAL_GENERATION_DISABLED_SETUP_ONLY'); }
  async fetchJob() { throw new Error('REAL_GENERATION_DISABLED_SETUP_ONLY'); }
  async download() { throw new Error('REAL_GENERATION_DISABLED_SETUP_ONLY'); }
}
