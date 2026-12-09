/**
 * electron-builder `beforeBuild` hook（Issue #27）。
 *
 * 返回 `false` 表示 node_modules 由 electron-builder 之外处理：暂存目录
 * （`scripts/build/stage-gui.mjs`）已经把运行时需要的生产包复制成真实目录，
 * 不安装、不重建、也不按依赖树校验。pi-ai 的 package.json 声明了本机未安装
 * 的可选 Provider（Anthropic/Bedrock/Google），全量校验必然失败；那些模块只在
 * 对应 Provider 被懒加载时才会 import，当前 OpenAI 兼容路径不需要它们。
 */
async function beforeBuild() {
  return false;
}

module.exports = beforeBuild;
module.exports.default = beforeBuild;
