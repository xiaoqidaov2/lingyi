#!/usr/bin/env node
/**
 * 渲染层 Tailwind 工具类（Issue #56）。
 *
 * 只产出 utilities（不含 preflight），因此不能交给 Vite 的 CSS 管线去 `@import`
 * `tailwindcss`；先由 Tailwind CLI 生成一份普通 CSS，再由 electron-vite 的渲染构建
 * 与 tokens.css / app.css 一起打包。
 *
 * 输出是构建中间物，不入库（见 .gitignore）。
 *
 * 用法：node scripts/build/tailwind.mjs
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const cli = path.join(repoRoot, 'node_modules', '@tailwindcss', 'cli', 'dist', 'index.mjs');
const input = path.join(repoRoot, 'src', 'renderer', 'styles', 'tailwind.css');
const output = path.join(repoRoot, 'src', 'renderer', 'styles', 'tailwind.generated.css');

try {
  execFileSync(process.execPath, [cli, '-i', input, '-o', output, '--minify'], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  console.log(`[tailwind] ${path.relative(repoRoot, output)}`);
} catch (error) {
  console.error(`[tailwind] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
