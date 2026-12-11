import path from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import { rendererBundleManifestPlugin } from './scripts/build/renderer-manifest.mjs';

/**
 * electron-vite 构建（PRD §14、Issue #56）。
 *
 * 三份产物保持迁移前的路径，main.ts / preload 的运行时假设不变：
 *   - main    → `dist/src/main/main.js`（ESM；`repoRoot` 仍由 `dist/src/main` 上溯三层）
 *   - preload → `dist/preload/main/preload.cjs`（`sandbox: true` 只接受 CJS）
 *   - renderer→ `dist/renderer/index.html` + `app.js` + `assets/*.css`
 *
 * 渲染进程打包成单文件，仍由 `<script src="./app.js">` 加载（ES 模块脚本，
 * 不内联、不 eval），CSP 不需放宽；CSS 仍从 index.html 的 link 进入构建。
 * 依赖由 Rollup/Vite 在构建期解析，手写模块注册表（旧 prepare-gui.mjs）随之删除。
 */
const repoRoot = import.meta.dirname;

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: path.join(repoRoot, 'dist', 'src', 'main'),
      emptyOutDir: true,
      target: 'node22',
      sourcemap: false,
      minify: false,
      lib: {
        entry: path.join(repoRoot, 'src', 'main', 'main.ts'),
        formats: ['es'],
      },
      rollupOptions: {
        output: {
          format: 'es',
          entryFileNames: 'main.js',
          chunkFileNames: 'chunks/[name]-[hash].js',
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: path.join(repoRoot, 'dist', 'preload', 'main'),
      emptyOutDir: true,
      target: 'node22',
      sourcemap: false,
      minify: false,
      lib: {
        entry: path.join(repoRoot, 'src', 'main', 'preload.ts'),
        formats: ['cjs'],
      },
      rollupOptions: {
        output: {
          format: 'cjs',
          entryFileNames: 'preload.cjs',
        },
      },
    },
  },
  renderer: {
    root: path.join(repoRoot, 'src', 'renderer'),
    // Issue #69：记录实际进入 app.js 的 node_modules 包，供 SBOM/第三方声明复核。
    plugins: [rendererBundleManifestPlugin({ repoRoot })],
    build: {
      outDir: path.join(repoRoot, 'dist', 'renderer'),
      emptyOutDir: true,
      sourcemap: false,
      minify: 'esbuild',
      rollupOptions: {
        output: {
          // 单入口、无代码分割：`<script src="./app.js">` 加载一个文件，不内联、不 eval。
          entryFileNames: 'app.js',
          assetFileNames: 'assets/[name]-[hash][extname]',
        },
      },
    },
  },
});
