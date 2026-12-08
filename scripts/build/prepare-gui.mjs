#!/usr/bin/env node
/**
 * GUI 打包前组装（无第三方打包器）。
 *
 * 渲染进程不允许引 Node 内置，也不额外引入打包依赖，所以这里做三件事：
 *   1. 把 `tsc -p tsconfig.renderer-cjs.json` 产出的 CommonJS 模块包进一个极小的注册表，
 *      拼成单个 `dist/renderer/app.js`（浏览器按 `<script src>` 加载，不 eval）。
 *   2. 把 React / ReactDOM / Scheduler 的 production 构建按裸模块名注册进去
 *      （react、react/jsx-runtime、react-dom、react-dom/client、scheduler）。
 *   3. 复制 index.html 与两份 CSS，并把 preload 落成 `.cjs`（`sandbox: true` 只接受 CJS）。
 *
 * 用法：node scripts/build/prepare-gui.mjs
 */
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const rendererBuild = path.join(repoRoot, 'dist-renderer');
const outDir = path.join(repoRoot, 'dist', 'renderer');
const preloadBuild = path.join(repoRoot, 'dist-preload', 'main', 'preload.js');
const preloadOut = path.join(repoRoot, 'dist', 'preload', 'main', 'preload.cjs');

const VENDOR = [
  ['react', 'react/cjs/react.production.js'],
  ['react/jsx-runtime', 'react/cjs/react-jsx-runtime.production.js'],
  ['scheduler', 'scheduler/cjs/scheduler.production.js'],
  ['react-dom', 'react-dom/cjs/react-dom.production.js'],
  ['react-dom/client', 'react-dom/cjs/react-dom-client.production.js'],
];

const PRELUDE = `(function () {
  'use strict';
  var registry = {};
  var cache = {};
  function normalize(fromId, id) {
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

function main() {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  // `contracts/*` 只是被 type-only 引用时的编译副产物，运行时不可达（边界检查另有约束）。
  const modules = listModules(rendererBuild).filter((entry) => !entry.id.startsWith('contracts/'));
  if (!modules.some((entry) => entry.id === 'renderer/main.js')) {
    throw new Error(`渲染进程构建产物缺少 renderer/main.js：${rendererBuild}`);
  }

  const parts = [PRELUDE];
  for (const [id, relative] of VENDOR) {
    parts.push(wrap(id, readFileSync(path.join(repoRoot, 'node_modules', relative), 'utf8')));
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

  mkdirSync(path.dirname(preloadOut), { recursive: true });
  copyFileSync(preloadBuild, preloadOut);

  console.log(`[prepare-gui] ${modules.length} 个渲染模块 → ${path.relative(repoRoot, outDir)}`);
  console.log(`[prepare-gui] preload → ${path.relative(repoRoot, preloadOut)}`);
}

try {
  main();
} catch (error) {
  console.error(`[prepare-gui] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
