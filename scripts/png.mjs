/**
 * 最小 PNG 解码器。
 *
 * 支持范围（覆盖实际需求，不多做）：
 *  - 位深 1/2/4/8，色彩类型 0(灰度) / 2(RGB) / 3(调色板) / 4(灰度+α) / 6(RGBA)
 *  - 非隔行
 *
 * 为什么需要这些：CARTO 的占位图是 **4-bit 调色板 PNG**（调色板恰好 16 项，
 * 这就解释了它「恒为 16 色」）；CDP 截图为 RGBA8；Esri 瓦片是 RGB8/调色板混合。
 * 项目里不想为了校验脚本引入 sharp/canvas 这类原生依赖，所以自己实现这个子集。
 */

import { inflateSync } from 'node:zlib';

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export const PNG = {
  decode(buf) {
    for (let i = 0; i < 8; i++) {
      if (buf[i] !== SIGNATURE[i]) throw new Error('不是 PNG 文件');
    }
    let pos = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    let palette = null;
    let trns = null;
    const idat = [];

    while (pos < buf.length) {
      const len = buf.readUInt32BE(pos);
      const type = buf.toString('ascii', pos + 4, pos + 8);
      const start = pos + 8;
      if (type === 'IHDR') {
        width = buf.readUInt32BE(start);
        height = buf.readUInt32BE(start + 4);
        bitDepth = buf[start + 8];
        colorType = buf[start + 9];
        interlace = buf[start + 12];
      } else if (type === 'PLTE') {
        palette = buf.subarray(start, start + len);
      } else if (type === 'tRNS') {
        trns = buf.subarray(start, start + len);
      } else if (type === 'IDAT') {
        idat.push(buf.subarray(start, start + len));
      } else if (type === 'IEND') {
        break;
      }
      pos = start + len + 4; // 跳过 CRC
    }

    if (interlace !== 0) throw new Error('不支持隔行 PNG');
    if (colorType === 3 && !palette) throw new Error('调色板 PNG 缺少 PLTE');

    const channels = channelCount(colorType);
    const bitsPerPixel = channels * bitDepth;
    const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8)); // 过滤器按整字节步进
    const stride = Math.ceil((width * bitsPerPixel) / 8);

    const raw = inflateSync(Buffer.concat(idat));
    const out = Buffer.alloc(width * height * 4);
    let line = Buffer.alloc(stride);
    let prev = Buffer.alloc(stride);
    let rp = 0;

    for (let y = 0; y < height; y++) {
      const filter = raw[rp++];
      raw.copy(line, 0, rp, Math.min(rp + stride, raw.length));
      rp += stride;
      unfilter(filter, line, prev, bpp);

      for (let x = 0; x < width; x++) {
        const d = (y * width + x) * 4;
        if (colorType === 3) {
          const idx = readSample(line, x, bitDepth);
          out[d] = palette[idx * 3] ?? 0;
          out[d + 1] = palette[idx * 3 + 1] ?? 0;
          out[d + 2] = palette[idx * 3 + 2] ?? 0;
          out[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
        } else if (colorType === 0) {
          const v = bitDepth === 8 ? line[x] : scaleSample(readSample(line, x, bitDepth), bitDepth);
          out[d] = v;
          out[d + 1] = v;
          out[d + 2] = v;
          out[d + 3] = 255;
        } else if (colorType === 4) {
          const v = line[x * 2];
          out[d] = v;
          out[d + 1] = v;
          out[d + 2] = v;
          out[d + 3] = line[x * 2 + 1];
        } else if (colorType === 2) {
          out[d] = line[x * 3];
          out[d + 1] = line[x * 3 + 1];
          out[d + 2] = line[x * 3 + 2];
          out[d + 3] = 255;
        } else {
          out[d] = line[x * 4];
          out[d + 1] = line[x * 4 + 1];
          out[d + 2] = line[x * 4 + 2];
          out[d + 3] = line[x * 4 + 3];
        }
      }
      prev = Buffer.from(line);
    }

    return { width, height, data: out, bitDepth, colorType };
  },
};

function channelCount(colorType) {
  switch (colorType) {
    case 0:
      return 1;
    case 2:
      return 3;
    case 3:
      return 1;
    case 4:
      return 2;
    case 6:
      return 4;
    default:
      throw new Error(`不支持的色彩类型 ${colorType}`);
  }
}

/** 从按位压缩的行里取出第 x 个采样值（1/2/4/8 bit）。 */
function readSample(line, x, bitDepth) {
  if (bitDepth === 8) return line[x];
  const perByte = 8 / bitDepth;
  const byte = line[Math.floor(x / perByte)];
  const shift = 8 - bitDepth * ((x % perByte) + 1);
  return (byte >> shift) & ((1 << bitDepth) - 1);
}

function scaleSample(v, bitDepth) {
  const max = (1 << bitDepth) - 1;
  return Math.round((v * 255) / max);
}

function unfilter(filter, line, prev, bpp) {
  const n = line.length;
  switch (filter) {
    case 0:
      return;
    case 1:
      for (let i = bpp; i < n; i++) line[i] = (line[i] + line[i - bpp]) & 0xff;
      return;
    case 2:
      for (let i = 0; i < n; i++) line[i] = (line[i] + prev[i]) & 0xff;
      return;
    case 3:
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? line[i - bpp] : 0;
        line[i] = (line[i] + ((left + prev[i]) >> 1)) & 0xff;
      }
      return;
    case 4:
      for (let i = 0; i < n; i++) {
        const a = i >= bpp ? line[i - bpp] : 0;
        const b = prev[i];
        const c = i >= bpp ? prev[i - bpp] : 0;
        line[i] = (line[i] + paeth(a, b, c)) & 0xff;
      }
      return;
    default:
      throw new Error(`未知 PNG 过滤器 ${filter}`);
  }
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}
