#!/usr/bin/env node
import { createHash } from 'node:crypto';
/**
 * LGPL 替换验证（TRD §8.7、§8.8；PRD §14）。
 *
 * 在打包产物（默认 `dist-gui/win-unpacked`）上证明 MaaFramework.dll 是独立、
 * 可替换的共享库，而不是静态链接进主程序：
 *
 *   1. 原样冒烟 → 退出 0，Maa 版本可读；
 *   2. 用同版本 npm 包里的副本覆盖 → 哈希不变，冒烟仍退出 0；
 *   3. 用同长度垃圾字节覆盖 → 冒烟必须失败（证明运行时真的加载这个文件）；
 *   4. 还原备份 → 冒烟恢复退出 0。
 *
 * 证据写入 `compliance/replacement-verification.json`（随安装包分发，供 pilot 核对）。
 * 任一步不符合预期退出 1；中途异常也会先尝试还原 DLL。
 *
 * 用法：node scripts/accept/replace-check.mjs [--product <win-unpacked>]
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { maaVersionString, runSmoke, smokeExe, smokePassed } from './lib/smoke.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const args = process.argv.slice(2);
const productIndex = args.indexOf('--product');
const PRODUCT =
  productIndex >= 0 && args[productIndex + 1] !== undefined
    ? path.resolve(args[productIndex + 1])
    : path.join(ROOT, 'dist-gui', 'win-unpacked');

const DLL_RELATIVE =
  'resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaFramework.dll';
const DLL = path.join(PRODUCT, ...DLL_RELATIVE.split('/'));
const SOURCE = path.join(ROOT, 'node_modules', '@maaxyz', 'maa-node-win32-x64', 'MaaFramework.dll');
const EVIDENCE_DIR = path.join(ROOT, 'artifacts', 'accept', 'g4');
const EVIDENCE = path.join(ROOT, 'compliance', 'replacement-verification.json');
const BACKUP = path.join(EVIDENCE_DIR, 'MaaFramework.dll.backup');
const EXE = smokeExe(PRODUCT);

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

function fail(message) {
  console.error(`[replace-check] ${message}`);
  process.exitCode = 1;
}

if (!existsSync(EXE)) {
  console.error(`[replace-check] product executable missing: ${EXE}`);
  process.exit(2);
}
if (!existsSync(DLL)) {
  console.error(`[replace-check] MaaFramework.dll missing: ${DLL}`);
  process.exit(2);
}
if (!existsSync(SOURCE)) {
  console.error(`[replace-check] replacement source missing: ${SOURCE}`);
  process.exit(2);
}

mkdirSync(EVIDENCE_DIR, { recursive: true });
rmSync(BACKUP, { force: true });
copyFileSync(DLL, BACKUP);

const originalSha256 = sha256(DLL);
const sourceSha256 = sha256(SOURCE);
const originalBytes = statSync(DLL).size;

const evidence = {
  schemaVersion: 1,
  performedAt: new Date().toISOString(),
  operator: '测试发布工程师',
  product: path.relative(ROOT, PRODUCT).split(path.sep).join('/'),
  dllPath: DLL_RELATIVE,
  originalSha256,
  originalBytes,
  replacementSource: 'node_modules/@maaxyz/maa-node-win32-x64/MaaFramework.dll',
  replacementSha256: sourceSha256,
  steps: [],
};

function recordStep(name, smoke, expectation) {
  evidence.steps.push({
    name,
    expectation,
    exitCode: smoke.exitCode,
    timedOut: smoke.timedOut,
    ok: smoke.result?.ok,
    maa: maaVersionString(smoke),
    error: smoke.result?.error,
  });
  return smoke;
}

let restored = false;
try {
  const before = recordStep(
    'before',
    await runSmoke(EXE, { outFile: path.join(EVIDENCE_DIR, 'smoke-before.json') }),
    'exit 0 with Maa version',
  );
  evidence.beforeSmoke = {
    exitCode: before.exitCode,
    ok: before.result?.ok,
    maa: maaVersionString(before),
  };
  if (!smokePassed(before)) fail(`baseline smoke failed (exit ${before.exitCode})`);

  copyFileSync(SOURCE, DLL);
  const replacedSha256 = sha256(DLL);
  evidence.replacedSha256 = replacedSha256;
  const afterReplace = recordStep(
    'after-replace',
    await runSmoke(EXE, { outFile: path.join(EVIDENCE_DIR, 'smoke-after-replace.json') }),
    'exit 0 with Maa version; replacement not blocked',
  );
  evidence.afterReplaceSmoke = {
    exitCode: afterReplace.exitCode,
    ok: afterReplace.result?.ok,
    maa: maaVersionString(afterReplace),
  };
  if (!smokePassed(afterReplace))
    fail(`smoke failed after replacing the DLL (exit ${afterReplace.exitCode})`);
  if (replacedSha256 !== sourceSha256) fail('replacement copy hash mismatch');

  // 同长度垃圾字节：能加载说明运行时根本没有读这个路径，替换验证无效。
  const corrupt = Buffer.alloc(originalBytes);
  for (let index = 0; index < corrupt.length; index += 1) corrupt[index] = index % 251;
  writeFileSync(DLL, corrupt);
  const corruptSmoke = recordStep(
    'corrupt',
    await runSmoke(EXE, {
      outFile: path.join(EVIDENCE_DIR, 'smoke-corrupt.json'),
      timeoutMs: 60_000,
    }),
    'non-zero exit; ok=false',
  );
  evidence.corruptSmoke = {
    exitCode: corruptSmoke.exitCode,
    ok: corruptSmoke.result?.ok,
    error: corruptSmoke.result?.error,
  };
  if (corruptSmoke.exitCode === 0 || corruptSmoke.result?.ok === true) {
    fail('corrupted DLL still smoked OK: the app does not load this file');
  }

  copyFileSync(BACKUP, DLL);
  restored = true;
  const restoredSmoke = recordStep(
    'restored',
    await runSmoke(EXE, { outFile: path.join(EVIDENCE_DIR, 'smoke-restored.json') }),
    'exit 0 with Maa version',
  );
  evidence.restoredSmoke = {
    exitCode: restoredSmoke.exitCode,
    ok: restoredSmoke.result?.ok,
    maa: maaVersionString(restoredSmoke),
  };
  if (!smokePassed(restoredSmoke))
    fail(`smoke failed after restoring the DLL (exit ${restoredSmoke.exitCode})`);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  if (!restored) {
    try {
      copyFileSync(BACKUP, DLL);
    } catch {
      // 还原失败必须在证据里可见。
      evidence.restoreError = 'failed to restore MaaFramework.dll from backup';
    }
  }
}

const failedSteps = evidence.steps.filter((step) => {
  if (step.name === 'corrupt') return step.exitCode === 0 || step.ok === true;
  return step.exitCode !== 0 || step.ok !== true;
});
evidence.conclusion =
  failedSteps.length === 0 && evidence.restoreError === undefined ? 'passed' : 'failed';
evidence.failedSteps = failedSteps.map((step) => step.name);
writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');

if (evidence.conclusion !== 'passed') {
  console.error(`[replace-check] FAIL — ${evidence.failedSteps.join(', ') || 'restore error'}`);
  process.exitCode = 1;
} else {
  console.log(
    `[replace-check] PASS — Maa ${evidence.beforeSmoke.maa}; replace→0; corrupt→${evidence.corruptSmoke.exitCode}; restore→0`,
  );
}
