import { deflateSync } from 'node:zlib';

/** 测试用最小 PNG 编码器：可按行指定过滤器，用于验证解码器的反过滤路径。 */

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, body: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'latin1');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length, 0);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([typeBytes, body])), 0);
  return Buffer.concat([length, typeBytes, body, checksum]);
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const distanceLeft = Math.abs(estimate - left);
  const distanceUp = Math.abs(estimate - up);
  const distanceUpLeft = Math.abs(estimate - upLeft);
  if (distanceLeft <= distanceUp && distanceLeft <= distanceUpLeft) return left;
  return distanceUp <= distanceUpLeft ? up : upLeft;
}

export type PngEncodeOptions = {
  width: number;
  height: number;
  /** 行优先 RGBA，长度 = width * height * 4。 */
  rgba: Uint8Array;
  /** 2 = RGB，6 = RGBA；缺省 6。 */
  colorType?: 2 | 6;
  /** 每行过滤器类型 0–4；缺省全 0。 */
  filters?: readonly number[];
};

export function encodePng(options: PngEncodeOptions): Buffer {
  const { width, height, rgba } = options;
  const colorType = options.colorType ?? 6;
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  const previous = new Uint8Array(stride);

  for (let y = 0; y < height; y += 1) {
    const row = new Uint8Array(stride);
    for (let x = 0; x < width; x += 1) {
      const source = (y * width + x) * 4;
      row[x * channels] = rgba[source] ?? 0;
      row[x * channels + 1] = rgba[source + 1] ?? 0;
      row[x * channels + 2] = rgba[source + 2] ?? 0;
      if (channels === 4) row[x * channels + 3] = rgba[source + 3] ?? 0;
    }

    const filter = options.filters?.[y] ?? 0;
    raw[y * (stride + 1)] = filter;
    for (let index = 0; index < stride; index += 1) {
      const value = row[index] ?? 0;
      const left = index >= channels ? (row[index - channels] ?? 0) : 0;
      const up = y > 0 ? (previous[index] ?? 0) : 0;
      const upLeft = y > 0 && index >= channels ? (previous[index - channels] ?? 0) : 0;
      let predicted: number;
      switch (filter) {
        case 0:
          predicted = 0;
          break;
        case 1:
          predicted = left;
          break;
        case 2:
          predicted = up;
          break;
        case 3:
          predicted = (left + up) >> 1;
          break;
        case 4:
          predicted = paeth(left, up, upLeft);
          break;
        default:
          throw new Error(`unsupported test filter ${filter}`);
      }
      raw[y * (stride + 1) + 1 + index] = (value - predicted) & 0xff;
    }
    previous.set(row);
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = colorType;
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;

  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function solidRgba(
  width: number,
  height: number,
  color: { r: number; g: number; b: number; a?: number },
): Uint8Array {
  const pixels = new Uint8Array(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    pixels[index * 4] = color.r;
    pixels[index * 4 + 1] = color.g;
    pixels[index * 4 + 2] = color.b;
    pixels[index * 4 + 3] = color.a ?? 255;
  }
  return pixels;
}
