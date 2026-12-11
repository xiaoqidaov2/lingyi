/**
 * 渲染进程「实际内联包」清单（Issue #69）。
 *
 * electron-vite 的 renderer 构建把 React、Radix、zustand 等依赖打进单文件
 * `dist/renderer/app.js`。构建结束后这些包既不在 dist-pack/dist/node_modules，
 * 也无法从压缩后的 bundle 文本可靠辨认，因此由 Vite 插件在 `moduleParsed`
 * 阶段记录真正进入模块图的 node_modules 包，随产物写出：
 *
 *   dist/renderer/renderer-bundled-packages.json
 *
 * 清单记录 bundle 的 sha256；compliance 与 check:gui-package 都先核对哈希，
 * 拒绝用旧构建的清单为新的 app.js 背书。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const RENDERER_BUNDLE_PATH = 'dist/renderer/app.js';
export const RENDERER_BUNDLE_FILE = 'app.js';
export const RENDERER_MANIFEST_PATH = 'dist/renderer/renderer-bundled-packages.json';
export const RENDERER_MANIFEST_FILE = 'renderer-bundled-packages.json';
export const MANIFEST_SCHEMA_VERSION = 1;

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const toPosix = (value) => value.split(path.sep).join('/');

function packageRootOf(id, repoRoot) {
  const normalized = id.replace(/\\/g, '/');
  const marker = '/node_modules/';
  if (normalized.startsWith('\0') || !normalized.includes(marker)) return undefined;
  let dir = path.dirname(normalized);
  for (;;) {
    const metaPath = path.join(dir, 'package.json');
    if (existsSync(metaPath)) {
      try {
        const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
        if (typeof meta.name === 'string' && meta.name.length > 0) return { dir, meta };
      } catch {
        return undefined;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir || toPosix(dir) === toPosix(repoRoot)) return undefined;
    dir = parent;
  }
}

/**
 * Vite 插件：构建期记录内联包，writeBundle 时连同 app.js 哈希写出清单。
 */
export function rendererBundleManifestPlugin({ repoRoot }) {
  const packages = new Map();
  let configOutDir;
  return {
    name: 'lingyi:renderer-bundle-manifest',
    apply: 'build',
    configResolved(config) {
      configOutDir = config.build.outDir;
    },
    moduleParsed(info) {
      const root = packageRootOf(info.id, repoRoot);
      if (root === undefined) return;
      const relative = toPosix(path.relative(repoRoot, root.dir));
      const existing = packages.get(relative);
      if (existing !== undefined) {
        existing.moduleCount += 1;
        return;
      }
      packages.set(relative, {
        name: root.meta.name,
        version: root.meta.version,
        path: relative,
        moduleCount: 1,
      });
    },
    writeBundle(outputOptions) {
      const dir = outputOptions.dir ?? configOutDir;
      if (dir === undefined) throw new Error('renderer build has no output directory');
      const bundleFile = path.join(dir, RENDERER_BUNDLE_FILE);
      const bytes = readFileSync(bundleFile);
      const manifest = {
        schemaVersion: MANIFEST_SCHEMA_VERSION,
        generatedAt: new Date().toISOString(),
        bundle: {
          path: toPosix(path.relative(repoRoot, bundleFile)),
          sha256: sha256(bytes),
          bytes: bytes.length,
        },
        packages: [...packages.values()].sort(
          (left, right) =>
            left.name.localeCompare(right.name) || left.version.localeCompare(right.version),
        ),
      };
      writeFileSync(
        path.join(dir, RENDERER_MANIFEST_FILE),
        `${JSON.stringify(manifest, null, 2)}\n`,
        'utf8',
      );
    },
  };
}

export function parseRendererManifest(text, label = 'renderer bundle manifest') {
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`);
  }
  if (manifest?.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    throw new Error(`${label} has unsupported schemaVersion ${manifest?.schemaVersion}`);
  }
  if (manifest.bundle?.path !== RENDERER_BUNDLE_PATH) {
    throw new Error(
      `${label} bundle.path is ${manifest.bundle?.path}, expected ${RENDERER_BUNDLE_PATH}`,
    );
  }
  if (
    typeof manifest.bundle.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(manifest.bundle.sha256)
  ) {
    throw new Error(`${label} bundle.sha256 is not a sha256 hex digest`);
  }
  if (!Number.isInteger(manifest.bundle.bytes) || manifest.bundle.bytes <= 0) {
    throw new Error(`${label} bundle.bytes is not a positive integer`);
  }
  if (!Array.isArray(manifest.packages) || manifest.packages.length === 0) {
    throw new Error(`${label} lists no bundled packages`);
  }
  const seenPaths = new Set();
  for (const entry of manifest.packages) {
    if (typeof entry?.name !== 'string' || typeof entry?.version !== 'string') {
      throw new Error(`${label} has a package without name/version`);
    }
    if (typeof entry?.path !== 'string' || !entry.path.startsWith('node_modules/')) {
      throw new Error(`${label} package ${entry?.name} has no node_modules path`);
    }
    if (seenPaths.has(entry.path)) {
      throw new Error(`${label} lists ${entry.path} twice`);
    }
    seenPaths.add(entry.path);
  }
  return manifest;
}

export function readRendererManifest(root) {
  const file = path.join(root, RENDERER_MANIFEST_PATH);
  if (!existsSync(file)) {
    throw new Error(
      `${RENDERER_MANIFEST_PATH} is missing; run \`npm run build\` so electron-vite records the renderer module graph`,
    );
  }
  return parseRendererManifest(readFileSync(file, 'utf8'));
}

export function assertBundleMatchesManifest(manifest, bytes, label = RENDERER_BUNDLE_PATH) {
  const actual = sha256(bytes);
  if (actual !== manifest.bundle.sha256) {
    throw new Error(
      `${label} sha256 ${actual} != manifest ${manifest.bundle.sha256}; the bundle was rebuilt but the manifest is stale`,
    );
  }
  if (bytes.length !== manifest.bundle.bytes) {
    throw new Error(
      `${label} is ${bytes.length} bytes but the manifest recorded ${manifest.bundle.bytes}`,
    );
  }
  return actual;
}
