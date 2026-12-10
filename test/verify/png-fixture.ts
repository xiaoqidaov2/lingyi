/** 测试用 PNG 夹具：编码器已移到 `src/core/verify/png-encode.ts`，这里只保留夹具辅助。 */

export { encodePng, type PngEncodeOptions } from '../../src/core/verify/png-encode.js';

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
