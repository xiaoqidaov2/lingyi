/**
 * 随包分发的生产包清单（单一来源）。
 *
 * `scripts/build/stage-gui.mjs` 按本清单把包复制进暂存目录，
 * `scripts/build/compliance.mjs` 按同一清单生成 SBOM 与第三方声明。
 * 新增运行时依赖时必须同时改这里，否则打包与合规记录会各说各话。
 */
export const RUNTIME_PACKAGES = [
  'zod',
  'partial-json',
  'openai',
  '@maaxyz/maa-node',
  '@maaxyz/maa-node-win32-x64',
  '@earendil-works/pi-ai',
  '@earendil-works/pi-schema',
  '@earendil-works/pi-telemetry',
];
