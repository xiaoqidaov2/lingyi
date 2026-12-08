import { inflateSync } from 'node:zlib';

/**
 * 最小 PNG 解码器（TRD §5.2 `pixel` 断言、§6.3 截图）。
 *
 * 支持子集：位深 8、颜色类型 2（RGB）或 6（RGBA）、非隔行、压缩方法 0、过滤方法 0。
 * 截图链路固定输出 8 位 PNG，因此调色板、16 位、隔行与 APNG 一律拒绝而不是猜测。
 * 只依赖 `node:zlib`，不引入图像库；CRC 不校验（内容完整性由帧内容哈希负责）。
 */

export class PngDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PngDecodeError';
  }
}

export type DecodedPngImage = {
  width: number;
  height: number;
  /** 8 位 RGBA，行优先，长度 = width * height * 4。 */
  pixels: Uint8Array;
};

const SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function hasSignature(data: Uint8Array): boolean {
  if (data.length < SIGNATURE.length) return false;
  for (let index = 0; index < SIGNATURE.length; index += 1) {
    if (data[index] !== SIGNATURE[index]) return false;
  }
  return true;
}

function readChunkType(data: Uint8Array, offset: number): string {
  return String.fromCharCode(
    data[offset] ?? 0,
    data[offset + 1] ?? 0,
    data[offset + 2] ?? 0,
    data[offset + 3] ?? 0,
  );
}

type Header = { width: number; height: number; channels: 3 | 4 };

function readHeader(body: Uint8Array): Header {
  if (body.length !== 13)
    throw new PngDecodeError(`png: IHDR must be 13 bytes, got ${body.length}`);
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const width = view.getUint32(0);
  const height = view.getUint32(4);
  const depth = body[8] ?? 0;
  const colorType = body[9] ?? 0;
  const compression = body[10] ?? 0;
  const filterMethod = body[11] ?? 0;
  const interlace = body[12] ?? 0;

  if (width === 0 || height === 0) throw new PngDecodeError('png: zero-sized image');
  if (depth !== 8) throw new PngDecodeError(`png: unsupported bit depth ${depth} (only 8)`);
  if (colorType !== 2 && colorType !== 6) {
    throw new PngDecodeError(`png: unsupported color type ${colorType} (only 2 and 6)`);
  }
  if (compression !== 0)
    throw new PngDecodeError(`png: unsupported compression method ${compression}`);
  if (filterMethod !== 0)
    throw new PngDecodeError(`png: unsupported filter method ${filterMethod}`);
  if (interlace !== 0) throw new PngDecodeError('png: interlaced images are not supported');

  return { width, height, channels: colorType === 6 ? 4 : 3 };
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const distanceLeft = Math.abs(estimate - left);
  const distanceUp = Math.abs(estimate - up);
  const distanceUpLeft = Math.abs(estimate - upLeft);
  if (distanceLeft <= distanceUp && distanceLeft <= distanceUpLeft) return left;
  return distanceUp <= distanceUpLeft ? up : upLeft;
}

function unfilter(raw: Buffer, width: number, height: number, channels: 3 | 4): Uint8Array {
  const stride = width * channels;
  const expected = (stride + 1) * height;
  if (raw.length < expected) {
    throw new PngDecodeError(
      `png: decompressed size ${raw.length} is smaller than expected ${expected}`,
    );
  }

  const scan = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)] ?? 0;
    const source = y * (stride + 1) + 1;
    const target = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[source + x] ?? 0;
      const left = x >= channels ? (scan[target + x - channels] ?? 0) : 0;
      const up = y > 0 ? (scan[target - stride + x] ?? 0) : 0;
      const upLeft = y > 0 && x >= channels ? (scan[target - stride + x - channels] ?? 0) : 0;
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
          throw new PngDecodeError(`png: unsupported filter type ${filter} in row ${y}`);
      }
      scan[target + x] = (value + predicted) & 0xff;
    }
  }
  return scan;
}

/**
 * 解码 PNG 为 RGBA 像素。失败抛 `PngDecodeError`，消息带具体原因；
 * 不做部分解码或占位像素。
 */
export function decodePng(data: Uint8Array): DecodedPngImage {
  if (data.length < 8) throw new PngDecodeError('png: file too short');
  if (!hasSignature(data)) throw new PngDecodeError('png: bad signature');

  let header: Header | undefined;
  const idat: Buffer[] = [];
  let sawEnd = false;
  let offset = 8;

  while (offset + 12 <= data.length) {
    const view = new DataView(data.buffer, data.byteOffset + offset, 8);
    const length = view.getUint32(0);
    const type = readChunkType(data, offset + 4);
    const bodyStart = offset + 8;
    const bodyEnd = bodyStart + length;
    if (bodyEnd + 4 > data.length) {
      throw new PngDecodeError(`png: chunk ${type} overruns the file`);
    }

    const body = data.subarray(bodyStart, bodyEnd);
    if (type === 'IHDR') {
      header = readHeader(body);
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(body));
    } else if (type === 'IEND') {
      sawEnd = true;
      break;
    }
    offset = bodyEnd + 4;
  }

  if (header === undefined) throw new PngDecodeError('png: missing IHDR chunk');
  if (idat.length === 0) throw new PngDecodeError('png: missing IDAT chunk');
  if (!sawEnd) throw new PngDecodeError('png: missing IEND chunk');

  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new PngDecodeError(`png: inflate failed: ${reason}`);
  }

  const scan = unfilter(raw, header.width, header.height, header.channels);
  const pixels = new Uint8Array(header.width * header.height * 4);
  const count = header.width * header.height;
  for (let index = 0; index < count; index += 1) {
    const source = index * header.channels;
    const target = index * 4;
    pixels[target] = scan[source] ?? 0;
    pixels[target + 1] = scan[source + 1] ?? 0;
    pixels[target + 2] = scan[source + 2] ?? 0;
    pixels[target + 3] = header.channels === 4 ? (scan[source + 3] ?? 0) : 255;
  }

  return { width: header.width, height: header.height, pixels };
}
