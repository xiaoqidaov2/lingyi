#!/usr/bin/env node
/**
 * G0 设备探针（只读）：加载 @maaxyz/maa-node，打印版本、能力与窗口列表。
 *
 * 约束（PRD §8.3、TRD §6.9 G0-4）：
 * - 不创建控制器、不截图、不发送任何输入；只调用 `Win32Controller.find()`。
 * - 输出为 JSON，便于写入 docs/g0-evidence/ 并计算 sha256。
 *
 * 用法：node scripts/g0/maa-capabilities.mjs
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';

const TIMEOUT_MS = 15_000;

function withTimeout(promise, ms, label) {
  const timeout = new Promise((_, reject) => {
    setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms).unref();
  });
  return Promise.race([promise, timeout]);
}

function parseMaaVersion(raw) {
  if (typeof raw !== 'string') return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(raw.trim());
  if (match === null) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    ...(match[4] !== undefined ? { prerelease: match[4] } : {}),
  };
}

function bindingVersion() {
  const require = createRequire(import.meta.url);
  const entry = require.resolve('@maaxyz/maa-node');
  const packageJson = path.join(path.dirname(entry), '..', 'package.json');
  return JSON.parse(readFileSync(packageJson, 'utf8')).version;
}

function toHwndHex(handle) {
  try {
    return `0x${BigInt(handle).toString(16).toUpperCase().padStart(8, '0')}`;
  } catch {
    return String(handle);
  }
}

function enumEntries(value) {
  return Object.entries(value ?? {}).map(([name, flag]) => ({ name, flag: String(flag) }));
}

async function main() {
  const started = Date.now();
  const module = await import('@maaxyz/maa-node');
  const maa = module.default ?? module;
  const loadMs = Date.now() - started;

  const version = maa.Global?.version ?? null;
  const versionFromMacro = maa.Global?.version_from_macro ?? null;

  const windows = await withTimeout(maa.Win32Controller.find(), TIMEOUT_MS, 'Win32Controller.find');

  const report = {
    probe: 'maa-capabilities',
    mode: 'read-only',
    sentInput: false,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    probedAt: new Date().toISOString(),
    loadMs,
    maaFramework: {
      version,
      versionFromMacro,
      parsed: parseMaaVersion(version),
    },
    binding: {
      package: '@maaxyz/maa-node',
      version: bindingVersion(),
    },
    controllers: {
      win32: typeof maa.Win32Controller === 'function',
      adb: typeof maa.AdbController === 'function',
    },
    capabilities: {
      win32ScreencapMethods: enumEntries(maa.Win32ScreencapMethod).filter(
        (entry) => entry.name !== 'All',
      ),
      win32InputMethods: enumEntries(maa.Win32InputMethod),
    },
    windows: (windows ?? []).map(([handle, className, title]) => ({
      hwndHex: toHwndHex(handle),
      hwndRaw: String(handle),
      className,
      title,
    })),
    windowCount: windows?.length ?? 0,
  };

  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  console.log(
    JSON.stringify(
      {
        probe: 'maa-capabilities',
        mode: 'read-only',
        sentInput: false,
        error: error instanceof Error ? error.message : String(error),
      },
      null,
      2,
    ),
  );
  process.exitCode = 1;
});
