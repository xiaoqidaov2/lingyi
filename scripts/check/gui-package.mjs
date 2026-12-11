#!/usr/bin/env node
/**
 * 打包产物检查（Issue #27、TRD §8.7）。
 *
 * 断言：
 *   1. `app.asar` 里有 pi-ai 与 Maa 绑定的 JS 入口（不是空壳）；
 *   2. `app.asar.unpacked` 里有 MaaFramework.dll 与 MaaNode.node（原生依赖可加载）；
 *   3. 整个 resources/ 下没有 DirectML.dll（合规）。
 *
 * 用法：node scripts/check/gui-package.mjs [dist-gui]
 * 退出码：0 通过，1 任何断言失败，2 路径/IO 错误。
 */
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import * as asar from '@electron/asar';

const REQUIRED_IN_ASAR = [
  'dist/node_modules/@earendil-works/pi-ai/dist/index.js',
  'dist/node_modules/@maaxyz/maa-node/dist/index-client.js',
  'dist/src/main/main.js',
  'dist/renderer/index.html',
  'dist/renderer/app.js',
  'dist/preload/main/preload.cjs',
];

const REQUIRED_UNPACKED = [
  'dist/node_modules/@maaxyz/maa-node-win32-x64/MaaFramework.dll',
  'dist/node_modules/@maaxyz/maa-node-win32-x64/MaaNode.node',
];

function walk(dir, hits) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, hits);
    else if (entry.isFile() && entry.name.toLowerCase() === 'directml.dll') hits.push(full);
  }
}

function main() {
  const output = path.resolve(
    process.argv[2] ?? path.join(import.meta.dirname, '..', '..', 'dist-gui'),
  );
  const resources = path.join(output, 'win-unpacked', 'resources');
  if (!existsSync(resources)) {
    console.error(`[gui-package] error: packaged resources not found: ${resources}`);
    return 2;
  }

  const problems = [];
  const asarPath = path.join(resources, 'app.asar');
  if (!existsSync(asarPath)) {
    problems.push('resources/app.asar is missing');
  } else {
    const entries = new Set(
      asar.listPackage(asarPath).map((entry) => entry.replace(/\\/g, '/').replace(/^\//, '')),
    );
    for (const required of REQUIRED_IN_ASAR) {
      if (!entries.has(required)) problems.push(`app.asar is missing ${required}`);
    }
    // 渲染产物由 electron-vite 打包后仍必须是独立的 `<script src>`，不能退回内联脚本。
    if (entries.has('dist/renderer/index.html')) {
      const htmlEntry = path.join('dist', 'renderer', 'index.html');
      const html = asar.extractFile(asarPath, htmlEntry).toString('utf8');
      if (!/<script[^>]*\bsrc="\.\/app\.js"/.test(html)) {
        problems.push('dist/renderer/index.html does not load ./app.js via <script src>');
      }
    }
  }

  const unpacked = path.join(resources, 'app.asar.unpacked');
  for (const required of REQUIRED_UNPACKED) {
    if (!existsSync(path.join(unpacked, ...required.split('/')))) {
      problems.push(`app.asar.unpacked is missing ${required}`);
    }
  }

  const directMl = [];
  walk(resources, directMl);
  for (const hit of directMl) {
    problems.push(`DirectML.dll must not ship: ${path.relative(resources, hit)}`);
  }

  if (problems.length > 0) {
    console.error(`[gui-package] FAIL — ${problems.length} problem(s):`);
    for (const problem of problems) console.error(`  - ${problem}`);
    return 1;
  }

  console.log(
    '[gui-package] OK — app.asar has pi-ai + Maa JS, unpacked MaaFramework.dll/MaaNode.node present, no DirectML.dll.',
  );
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`[gui-package] error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
