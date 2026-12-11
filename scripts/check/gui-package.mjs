#!/usr/bin/env node
/**
 * 打包产物检查（Issue #27、TRD §8.7；Issue #69：渲染内联依赖）。
 *
 * 断言：
 *   1. `app.asar` 里有 pi-ai 与 Maa 绑定的 JS 入口（不是空壳）；
 *   2. `app.asar.unpacked` 里有 MaaFramework.dll 与 MaaNode.node（原生依赖可加载）；
 *   3. 整个 resources/ 下没有 DirectML.dll（合规）。
 *   4. `app.asar` 内的 renderer 模块图清单与 app.js 哈希一致；
 *      SBOM 逐项覆盖清单中的内联包（缺项即失败）。
 *
 * 用法：node scripts/check/gui-package.mjs [dist-gui] [--sbom <SBOM.json>]
 * 退出码：0 通过，1 任何断言失败，2 路径/IO 错误。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import * as asar from '@electron/asar';
import {
  assertBundleMatchesManifest,
  parseRendererManifest,
  RENDERER_BUNDLE_PATH,
  RENDERER_MANIFEST_PATH,
} from '../build/renderer-manifest.mjs';
import { compareRendererBundle } from './renderer-sbom.mjs';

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

// @electron/asar 的 extractFile 在 Windows 上要求反斜杠路径。
const asarEntry = (posixPath) => path.join(...posixPath.split('/'));

function walk(dir, hits) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, hits);
    else if (entry.isFile() && entry.name.toLowerCase() === 'directml.dll') hits.push(full);
  }
}

function parseArgs(argv) {
  let output;
  let sbom;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--sbom') {
      index += 1;
      if (argv[index] === undefined) throw new Error('--sbom requires a path');
      sbom = argv[index];
    } else if (output === undefined) {
      output = arg;
    } else {
      throw new Error(`unexpected argument: ${arg}`);
    }
  }
  return { output, sbom };
}

function checkSbom(manifest, output, explicitSbom) {
  const problems = [];
  const repoRoot = path.resolve(import.meta.dirname, '..', '..');
  const packagedSbom = path.join(output, 'win-unpacked', 'sbom.cdx.json');
  const repoFallback = path.join(repoRoot, 'compliance', 'SBOM.json');
  const sbomPath =
    explicitSbom === undefined
      ? existsSync(packagedSbom)
        ? packagedSbom
        : existsSync(repoFallback)
          ? repoFallback
          : undefined
      : path.resolve(explicitSbom);

  if (sbomPath === undefined) {
    problems.push('no SBOM found (win-unpacked/sbom.cdx.json or compliance/SBOM.json)');
    return { problems, sbomPath };
  }
  if (!existsSync(sbomPath)) {
    problems.push(`SBOM not found: ${sbomPath}`);
    return { problems, sbomPath };
  }
  let sbom;
  try {
    sbom = JSON.parse(readFileSync(sbomPath, 'utf8'));
  } catch (error) {
    problems.push(`SBOM is not valid JSON (${sbomPath}): ${error.message}`);
    return { problems, sbomPath };
  }
  problems.push(...compareRendererBundle(manifest, sbom).map((problem) => `SBOM: ${problem}`));
  return { problems, sbomPath };
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[gui-package] error: ${error.message}`);
    return 2;
  }
  const output = path.resolve(
    options.output ?? path.join(import.meta.dirname, '..', '..', 'dist-gui'),
  );
  const resources = path.join(output, 'win-unpacked', 'resources');
  if (!existsSync(resources)) {
    console.error(`[gui-package] error: packaged resources not found: ${resources}`);
    return 2;
  }

  const problems = [];
  const asarPath = path.join(resources, 'app.asar');
  let manifest;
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
    // Issue #69：清单必须由构建产生，且与包内 app.js 哈希绑定。
    if (!entries.has(RENDERER_MANIFEST_PATH)) {
      problems.push(
        `app.asar is missing ${RENDERER_MANIFEST_PATH}; rebuild the renderer so it records bundled packages`,
      );
    } else {
      try {
        manifest = parseRendererManifest(
          asar.extractFile(asarPath, asarEntry(RENDERER_MANIFEST_PATH)).toString('utf8'),
          `packaged ${RENDERER_MANIFEST_PATH}`,
        );
        assertBundleMatchesManifest(
          manifest,
          asar.extractFile(asarPath, asarEntry(RENDERER_BUNDLE_PATH)),
          `packaged ${RENDERER_BUNDLE_PATH}`,
        );
      } catch (error) {
        problems.push(error instanceof Error ? error.message : String(error));
        manifest = undefined;
      }
    }
  }

  let sbomPath;
  if (manifest !== undefined) {
    const sbomCheck = checkSbom(manifest, output, options.sbom);
    problems.push(...sbomCheck.problems);
    sbomPath = sbomCheck.sbomPath;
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
    `[gui-package] OK — app.asar has pi-ai + Maa JS, unpacked MaaFramework.dll/MaaNode.node present, no DirectML.dll; SBOM covers ${manifest.packages.length} bundled renderer packages (${sbomPath}).`,
  );
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`[gui-package] error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
