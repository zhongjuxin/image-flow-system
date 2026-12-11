import { readFile, realpath } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { isSafeInputPath } from './preflight.mjs';

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function inspectPng(buffer, limits) {
  if (buffer.length > limits.max_input_bytes) throw new Error('图片超过字节上限');
  if (!buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('文件不是真实 PNG');
  let offset = 8;
  let width, height, channels;
  let ended = false;
  let idatEnded = false;
  const payload = [];
  while (offset < buffer.length) {
    if (offset + 12 > buffer.length) throw new Error('PNG 块截断');
    const length = buffer.readUInt32BE(offset);
    if (offset + length + 12 > buffer.length) throw new Error('PNG 块越界');
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) throw new Error('PNG 块类型无效');
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (crc32(buffer.subarray(offset + 4, offset + 8 + length)) !== buffer.readUInt32BE(offset + 8 + length)) throw new Error('PNG CRC 校验失败');
    if (offset === 8 && type !== 'IHDR') throw new Error('PNG 缺少首部');
    if (type === 'IHDR') {
      if (offset !== 8 || length !== 13) throw new Error('PNG 首部无效');
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[data[9]];
      if (!width || !height || width * height > limits.max_pixels) throw new Error('PNG 尺寸超过限制或为零');
      if (data[8] !== 8 || !channels || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw new Error('首版仅支持非交错、8 位、非索引色 PNG');
    } else if (type === 'IDAT') {
      if (idatEnded) throw new Error('PNG 图像数据块不连续');
      payload.push(data);
    } else if (type === 'IEND') {
      if (length !== 0 || offset + 12 !== buffer.length) throw new Error('PNG 结束块或尾部无效');
      ended = true;
    } else {
      if (payload.length) idatEnded = true;
      if (['acTL', 'fcTL', 'fdAT'].includes(type)) throw new Error('首版不接受动画 PNG');
      if (type[0] === type[0].toUpperCase() && type !== 'PLTE') throw new Error('PNG 含未知关键块');
    }
    offset += length + 12;
  }
  if (!ended || !payload.length) throw new Error('PNG 缺少图像数据或结束块');
  const rowBytes = width * channels + 1;
  const raw = inflateSync(Buffer.concat(payload), { maxOutputLength: rowBytes * height });
  if (raw.length !== rowBytes * height) throw new Error('PNG 像素数据长度错误');
  for (let row = 0; row < height; row++) if (raw[row * rowBytes] > 4) throw new Error('PNG 行过滤器无效');
  return { format: 'png', width, height, bytes: buffer.length, sha256: createHash('sha256').update(buffer).digest('hex') };
}

export async function inspectTaskFiles(tasks, root, limits) {
  const resolvedRoot = await realpath(root);
  const rows = [];
  const hashes = new Map();
  for (const task of tasks) {
    for (const image of task.input_images) {
      if (!isSafeInputPath(image)) throw new Error('不安全的图片路径');
      const allowedDirectory = image.startsWith('inputs/') ? 'inputs' : 'examples/images';
      const full = await realpath(resolve(root, image));
      const rel = relative(resolve(resolvedRoot, allowedDirectory), full);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('图片通过符号链接越过允许目录');
      const { stat } = await import('node:fs/promises');
      const metadata = await stat(full);
      if (!metadata.isFile() || metadata.size > limits.max_input_bytes) throw new Error('图片不是普通文件或超过大小限制');
      const info = inspectPng(await readFile(full), limits);
      const previous = hashes.get(info.sha256);
      if (previous && previous !== task.source_group_id) throw new Error('完全相同的原图必须使用相同 source_group_id');
      hashes.set(info.sha256, task.source_group_id);
      rows.push({ task_id: task.task_id, source_id: task.source_id, path: image, ...info });
    }
  }
  return rows;
}
