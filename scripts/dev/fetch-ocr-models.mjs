#!/usr/bin/env node
/**
 * 下载 MaaFramework 使用的 PP-OCR 模型（det.onnx / rec.onnx / keys.txt）。
 *
 * 默认落到 `resources/maa/ocr`，该目录被 .gitignore 排除：ONNX 不进 git。
 * `LINGYI_OCR_MODELS` 可覆盖目标目录，识别运行时读同一个变量。
 *
 * 用法：
 *   node scripts/dev/fetch-ocr-models.mjs [--dest <dir>] [--force]
 */
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const BASE_URL = 'https://github.com/MaaXYZ/MaaCommonAssets/raw/main/OCR/ppocr_v3/zh_cn';
const FILES = ['det.onnx', 'rec.onnx', 'keys.txt'];
const REQUEST_TIMEOUT_MS = 900_000;

function usage(message) {
  if (message !== undefined) console.error(message);
  console.error('usage: node scripts/dev/fetch-ocr-models.mjs [--dest <dir>] [--force]');
  process.exit(2);
}

function parseArgs(argv) {
  const options = { force: false, dest: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--force') {
      options.force = true;
    } else if (arg === '--dest') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) usage('--dest needs a directory');
      options.dest = path.resolve(value);
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      usage();
    } else {
      usage(`unknown argument: ${arg}`);
    }
  }
  return options;
}

async function download(url, dest) {
  const response = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok || response.body === null) {
    throw new Error(`GET ${url} failed: HTTP ${response.status} ${response.statusText}`);
  }
  const expected = Number(response.headers.get('content-length') ?? '0');
  const encoded = response.headers.get('content-encoding') !== null;
  const part = `${dest}.part`;
  await pipeline(Readable.fromWeb(response.body), createWriteStream(part));
  const size = statSync(part).size;
  // fetch 会自动解压 gzip；此时 content-length 是压缩后长度，不能拿来比对解压后的文件。
  if (!encoded && expected > 0 && size !== expected) {
    rmSync(part, { force: true });
    throw new Error(`GET ${url} truncated: expected ${expected} bytes, got ${size}`);
  }
  renameSync(part, dest);
  return size;
}

const options = parseArgs(process.argv.slice(2));
const dest =
  options.dest ??
  path.resolve(process.env.LINGYI_OCR_MODELS?.trim() || path.join(ROOT, 'resources', 'maa', 'ocr'));
mkdirSync(dest, { recursive: true });
console.log(`models -> ${dest}`);

let failed = false;
for (const file of FILES) {
  const target = path.join(dest, file);
  if (!options.force && existsSync(target) && statSync(target).size > 0) {
    console.log(`skip ${file} (${statSync(target).size} bytes, use --force to redownload)`);
    continue;
  }
  try {
    const size = await download(`${BASE_URL}/${file}`, target);
    console.log(`ok   ${file} (${size} bytes)`);
  } catch (error) {
    failed = true;
    console.error(`fail ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

process.exitCode = failed ? 1 : 0;
