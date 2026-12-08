import assert from 'node:assert/strict';
import test from 'node:test';
import { decodePng, PngDecodeError } from '../../src/core/verify/png.js';
import { encodePng } from './png-fixture.js';

function sampleRgba(width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    pixels[index * 4] = (index * 17) & 0xff;
    pixels[index * 4 + 1] = (index * 29) & 0xff;
    pixels[index * 4 + 2] = (index * 43) & 0xff;
    pixels[index * 4 + 3] = 255 - (index % 7);
  }
  return pixels;
}

function assertPngError(data: Uint8Array, pattern: RegExp): void {
  assert.throws(
    () => decodePng(data),
    (error: unknown) => error instanceof PngDecodeError && pattern.test(error.message),
  );
}

test('decodes RGBA with every filter type and returns RGBA pixels', () => {
  const width = 4;
  const height = 5;
  const rgba = sampleRgba(width, height);
  const png = encodePng({ width, height, rgba, filters: [0, 1, 2, 3, 4] });

  const decoded = decodePng(png);
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  assert.deepEqual(decoded.pixels, rgba);
});

test('decodes RGB and expands alpha to opaque', () => {
  const width = 3;
  const height = 2;
  const rgba = sampleRgba(width, height);
  const png = encodePng({ width, height, rgba, colorType: 2, filters: [4, 1] });

  const decoded = decodePng(png);
  assert.equal(decoded.pixels.length, width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    assert.equal(decoded.pixels[index * 4], rgba[index * 4]);
    assert.equal(decoded.pixels[index * 4 + 1], rgba[index * 4 + 1]);
    assert.equal(decoded.pixels[index * 4 + 2], rgba[index * 4 + 2]);
    assert.equal(decoded.pixels[index * 4 + 3], 255);
  }
});

test('rejects a bad signature', () => {
  const png = encodePng({ width: 1, height: 1, rgba: sampleRgba(1, 1) });
  const broken = Uint8Array.from(png);
  broken[1] = 0;
  assertPngError(broken, /bad signature/);
});

test('rejects unsupported color types and interlacing', () => {
  const png = encodePng({ width: 1, height: 1, rgba: sampleRgba(1, 1) });
  const palette = Uint8Array.from(png);
  palette[8 + 8 + 9] = 0; // IHDR color type
  assertPngError(palette, /unsupported color type 0/);

  const interlaced = Uint8Array.from(png);
  interlaced[8 + 8 + 12] = 1; // IHDR interlace method
  assertPngError(interlaced, /interlaced/);
});

test('rejects truncated files and missing IDAT', () => {
  const png = encodePng({ width: 2, height: 2, rgba: sampleRgba(2, 2) });
  assertPngError(png.subarray(0, 20), /overruns|missing IHDR/);

  // 只保留签名 + IHDR + IEND，删掉 IDAT。
  const headerEnd = 8 + 8 + 13 + 4;
  const tailStart = png.length - 12;
  const withoutIdat = Buffer.concat([png.subarray(0, headerEnd), png.subarray(tailStart)]);
  assertPngError(withoutIdat, /missing IDAT/);
});
