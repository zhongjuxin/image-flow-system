import { inspectPng } from '../../files.mjs';
import { imageLimits } from '../tasks.mjs';

export function visionImage(bytes) {
  if (!Buffer.isBuffer(bytes)) throw new Error('INVALID_VISION_IMAGE');
  const metadata = inspectPng(bytes, imageLimits);
  return { metadata, part: { type: 'image_url', image_url: { url: `data:image/png;base64,${bytes.toString('base64')}`, detail: 'high' } } };
}
