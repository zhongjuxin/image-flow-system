import { deflateSync } from 'node:zlib';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root } from './common.mjs';
import { crc32 } from '../lib/files.mjs';

export function makePng(index = 0) {
  const width = 64, height = 64;
  const pixels = Buffer.alloc((width * 3 + 1) * height);
  const colors = [[190, 65, 60], [60, 165, 90], [60, 95, 190]];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const color = x >= 16 && x < 48 && y >= 16 && y < 48 ? colors[index] : [240, 240, 240];
      const at = y * (width * 3 + 1) + 1 + x * 3;
      pixels.set(color, at);
    }
  }
  function chunk(type, data) {
    const name = Buffer.from(type);
    const output = Buffer.alloc(data.length + 12);
    output.writeUInt32BE(data.length);
    name.copy(output, 4); data.copy(output, 8);
    output.writeUInt32BE(crc32(Buffer.concat([name, data])), data.length + 8);
    return output;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(root, 'scripts/build-fixtures.mjs')) {
  await mkdir(resolve(root, 'examples/images'), { recursive: true });
  for (let index = 0; index < 3; index++) {
    const target = resolve(root, `examples/images/source-00${index + 1}.png`);
    const generated = makePng(index);
    try {
      const existing = await readFile(target);
      if (!existing.equals(generated)) throw new Error('已有样例与生成器不一致；拒绝覆盖');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await writeFile(target, generated, { flag: 'wx' });
    }
  }
  console.log('三张合成几何 PNG 已生成或确认一致；没有调用图像模型。');
}
