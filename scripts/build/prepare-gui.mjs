#!/usr/bin/env node
/**
 * GUI 打包前组装（无第三方打包器）。
 *
 * 渲染进程不允许引 Node 内置，也不额外引入打包依赖，所以这里做四件事：
 *   1. 把 `tsc -p tsconfig.renderer-cjs.json` 产出的 CommonJS 模块包进一个极小的注册表，
 *      拼成单个 `dist/renderer/app.js`（浏览器按 `<script src>` 加载，不 eval）。
 *   2. 把 React / ReactDOM / Scheduler 的 production 构建按裸模块名注册进去，
 *      再按真实 require 图注册 shadcn 用到的 Radix / cva / clsx / tailwind-merge。
 *   3. 用 Tailwind CLI 生成工具类（只产出 utilities，不含 preflight，避免改写现有皮肤）。
 *   4. 复制 index.html 与两份手写 CSS，并把 preload 落成 `.cjs`（`sandbox: true` 只接受 CJS）。
 *
 * 用法：node scripts/build/prepare-gui.mjs
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const rendererBuild = path.join(repoRoot, 'dist-renderer');
const outDir = path.join(repoRoot, 'dist', 'renderer');
const preloadBuild = path.join(repoRoot, 'dist-preload', 'main', 'preload.js');
const preloadOut = path.join(repoRoot, 'dist', 'preload', 'main', 'preload.cjs');
const repoRequire = createRequire(path.join(repoRoot, 'package.json'));

const VENDOR = [
  ['react', 'react/cjs/react.production.js'],
  ['react/jsx-runtime', 'react/cjs/react-jsx-runtime.production.js'],
  ['scheduler', 'scheduler/cjs/scheduler.production.js'],
  ['react-dom', 'react-dom/cjs/react-dom.production.js'],
  ['react-dom/client', 'react-dom/cjs/react-dom-client.production.js'],
];

/** 已由 VENDOR 按裸名注册的模块；Radix 依赖它们时不再重复进入 require 图。 */
const VENDOR_NAMES = new Set([
  'react',
  'react/jsx-runtime',
  'scheduler',
  'react-dom',
  'react-dom/client',
]);

/** shadcn 基础件实际用到的第三方包；从这些入口按 require 图递归注册。 */
const VENDOR_ROOTS = [
  '@radix-ui/react-slot',
  '@radix-ui/react-toggle-group',
  '@radix-ui/react-dialog',
  '@radix-ui/react-dropdown-menu',
  '@radix-ui/react-tooltip',
  'class-variance-authority',
  'clsx',
  'tailwind-merge',
  'zustand',
];

function prelude(aliases) {
  return `(function () {
  'use strict';
  var registry = {};
  var cache = {};
  var aliases = ${JSON.stringify(aliases)};
  function normalize(fromId, id) {
    if (aliases[id] !== undefined) return aliases[id];
    if (id.charAt(0) !== '.') return id;
    var base = fromId.split('/');
    base.pop();
    var parts = id.split('/');
    for (var i = 0; i < parts.length; i += 1) {
      var part = parts[i];
      if (part === '.' || part === '') continue;
      if (part === '..') base.pop();
      else base.push(part);
    }
    return base.join('/');
  }
  function define(id, factory) { registry[id] = factory; }
  function load(id, fromId) {
    var key = normalize(fromId, id);
    if (cache[key] !== undefined) return cache[key].exports;
    var factory = registry[key];
    // CommonJS 允许省略 .js / index.js；注册表按真实文件名存放，运行时补一次解析。
    if (factory === undefined && registry[key + '.js'] !== undefined) {
      key = key + '.js';
      if (cache[key] !== undefined) return cache[key].exports;
      factory = registry[key];
    }
    if (factory === undefined && registry[key + '/index.js'] !== undefined) {
      key = key + '/index.js';
      if (cache[key] !== undefined) return cache[key].exports;
      factory = registry[key];
    }
    if (factory === undefined) throw new Error('未注册的模块: ' + key);
    var module = { exports: {} };
    cache[key] = module;
    factory(module, module.exports, function (next) { return load(next, key); });
    return module.exports;
  }
  window.__lyDefine = define;
  window.__lyRequire = function (id) { return load(id, ''); };
})();
`;
}

function listModules(dir, prefix = '') {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...listModules(full, rel));
    else if (entry.isFile() && entry.name.endsWith('.js')) found.push({ id: rel, file: full });
  }
  return found.sort((a, b) => a.id.localeCompare(b.id));
}

function wrap(id, source) {
  return `__lyDefine(${JSON.stringify(id)}, function (module, exports, require) {\n${source}\n});\n`;
}

function toId(file) {
  return path.resolve(file).split(path.sep).join('/');
}

/**
 * 按真实 require 图收集第三方模块：文件按绝对 id 注册，裸包名进 aliases。
 * 这样 Radix 内部的 `require("@radix-ui/react-compose-refs")` 与相对 require 都能解析。
 */
function collectVendor() {
  const files = new Map();
  const aliases = {};
  const visit = (spec, fromFile) => {
    if (VENDOR_NAMES.has(spec) || spec.startsWith('node:')) return;
    let resolved;
    try {
      resolved =
        fromFile === undefined ? repoRequire.resolve(spec) : createRequire(fromFile).resolve(spec);
    } catch {
      return;
    }
    if (!resolved.endsWith('.js')) return;
    const id = toId(resolved);
    if (!spec.startsWith('.')) aliases[spec] = id;
    if (files.has(id)) return;
    files.set(id, resolved);
    const source = readFileSync(resolved, 'utf8');
    for (const match of source.matchAll(/require\(["']([^"']+)["']\)/g)) visit(match[1], resolved);
  };
  for (const root of VENDOR_ROOTS) visit(root, undefined);
  return { files, aliases };
}

function buildTailwind() {
  const cli = path.join(repoRoot, 'node_modules', '@tailwindcss', 'cli', 'dist', 'index.mjs');
  execFileSync(
    process.execPath,
    [
      cli,
      '-i',
      path.join(repoRoot, 'src', 'renderer', 'styles', 'tailwind.css'),
      '-o',
      path.join(outDir, 'tailwind.css'),
      '--minify',
    ],
    { cwd: repoRoot, stdio: 'inherit' },
  );
}

function main() {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  // `contracts/*` 只是被 type-only 引用时的编译副产物，运行时不可达（边界检查另有约束）。
  const modules = listModules(rendererBuild).filter((entry) => !entry.id.startsWith('contracts/'));
  if (!modules.some((entry) => entry.id === 'renderer/main.js')) {
    throw new Error(`渲染进程构建产物缺少 renderer/main.js：${rendererBuild}`);
  }

  const vendor = collectVendor();
  const parts = [prelude(vendor.aliases)];
  for (const [id, relative] of VENDOR) {
    parts.push(wrap(id, readFileSync(path.join(repoRoot, 'node_modules', relative), 'utf8')));
  }
  for (const [id, file] of vendor.files) {
    parts.push(wrap(id, readFileSync(file, 'utf8')));
  }
  for (const entry of modules) {
    parts.push(wrap(entry.id, readFileSync(entry.file, 'utf8')));
  }
  parts.push('__lyRequire("renderer/main.js");\n');
  writeFileSync(path.join(outDir, 'app.js'), parts.join('\n'), 'utf8');

  for (const [from, to] of [
    [path.join(repoRoot, 'src', 'renderer', 'index.html'), 'index.html'],
    [path.join(repoRoot, 'src', 'renderer', 'styles', 'tokens.css'), 'tokens.css'],
    [path.join(repoRoot, 'src', 'renderer', 'styles', 'app.css'), 'app.css'],
  ]) {
    copyFileSync(from, path.join(outDir, to));
  }
  buildTailwind();

  mkdirSync(path.dirname(preloadOut), { recursive: true });
  copyFileSync(preloadBuild, preloadOut);

  console.log(
    `[prepare-gui] ${modules.length} 个渲染模块 + ${vendor.files.size} 个第三方模块 → ${path.relative(repoRoot, outDir)}`,
  );
  console.log(`[prepare-gui] preload → ${path.relative(repoRoot, preloadOut)}`);
}

try {
  main();
} catch (error) {
  console.error(`[prepare-gui] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
