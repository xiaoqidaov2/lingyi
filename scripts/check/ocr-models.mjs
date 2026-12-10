#!/usr/bin/env node
/**
 * 打包前 OCR 模型检查（G4 发布门）。
 *
 * PP-OCRv3 模型（det.onnx / rec.onnx / keys.txt）被 .gitignore 排除、需本机下载。
 * 缺文件时 electron-builder 仍会产出安装包，但 OCR 不可用且 SBOM 会少组件；
 * 因此 `npm run package` 在构建前必须在这里硬失败。
 * `npm run build:gui`（--dir 开发包）不调用本检查。
 *
 * 用法：node scripts/check/ocr-models.mjs [--root <repo>]
 * 退出码：0 通过，1 模型缺失或为空，2 参数错误。
 */
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const REQUIRED_OCR_FILES = ['det.onnx', 'rec.onnx', 'keys.txt'];
export const FETCH_COMMAND = 'node scripts/dev/fetch-ocr-models.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function checkOcrModels(root) {
  const dir = path.join(root, 'resources', 'maa', 'ocr');
  const problems = [];
  const present = [];
  for (const name of REQUIRED_OCR_FILES) {
    const file = path.join(dir, name);
    if (!existsSync(file)) {
      problems.push(`missing ${name} (${file})`);
      continue;
    }
    const size = statSync(file).size;
    if (size === 0) {
      problems.push(`empty ${name} (${file})`);
      continue;
    }
    present.push({ name, file, size });
  }
  return { dir, problems, present };
}

function parseRoot(argv) {
  let root;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        console.error('[check:ocr] --root needs a directory');
        process.exit(2);
      }
      root = path.resolve(value);
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.error('usage: node scripts/check/ocr-models.mjs [--root <repo>]');
      process.exit(0);
    } else {
      console.error(`[check:ocr] unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return root ?? path.resolve(HERE, '..', '..');
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const root = parseRoot(process.argv.slice(2));
  const { dir, problems, present } = checkOcrModels(root);
  if (problems.length > 0) {
    console.error(
      `[check:ocr] FAIL — ${problems.length}/${REQUIRED_OCR_FILES.length} OCR model(s) unusable under ${dir}:`,
    );
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error(`[check:ocr] 修复：${FETCH_COMMAND}`);
    process.exitCode = 1;
  } else {
    const total = present.reduce((sum, item) => sum + item.size, 0);
    const detail = present.map((item) => `${item.name} ${item.size}`).join(', ');
    console.log(
      `[check:ocr] ok — ${present.length}/${REQUIRED_OCR_FILES.length} models (${total} bytes): ${detail}`,
    );
  }
}
