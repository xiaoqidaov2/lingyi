/**
 * WCAG 2.x 对比度计算（NFR-09 / TRD §7.9）。不新增依赖：只做 sRGB 相对亮度。
 *
 * 阈值按 WCAG AA：正文 4.5:1；大字（≥24px，或 ≥18.66px 粗体）3:1。
 */

export type Rgb = { r: number; g: number; b: number };

export type ContrastSize = 'body' | 'large' | 'info';

export type ContrastPair = {
  name: string;
  /** tokens.css 里的令牌名，不含 `--`。 */
  fg: string;
  bg: string;
  size: ContrastSize;
};

export type PairAudit = {
  pair: ContrastPair;
  ratio: number;
  threshold: number | undefined;
  passed: boolean | undefined;
};

export function parseHexColor(value: string): Rgb {
  const match = /^#([0-9a-fA-F]{6})$/.exec(value);
  const hex = match?.[1];
  if (hex === undefined) {
    throw new Error(`not a #RRGGBB color: ${JSON.stringify(value)}`);
  }
  return {
    r: Number.parseInt(hex.slice(0, 2), 16),
    g: Number.parseInt(hex.slice(2, 4), 16),
    b: Number.parseInt(hex.slice(4, 6), 16),
  };
}

/** sRGB 通道线性化；0.04045 与 2.4 是 WCAG 2.1 的定义值。 */
function linearChannel(value: number): number {
  const channel = value / 255;
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(rgb: Rgb): number {
  return (
    0.2126 * linearChannel(rgb.r) + 0.7152 * linearChannel(rgb.g) + 0.0722 * linearChannel(rgb.b)
  );
}

export function contrastRatio(fg: Rgb, bg: Rgb): number {
  const first = relativeLuminance(fg);
  const second = relativeLuminance(bg);
  const lighter = Math.max(first, second);
  const darker = Math.min(first, second);
  return (lighter + 0.05) / (darker + 0.05);
}

/** 从 tokens.css 取 `--name: #rrggbb;`；阴影等非纯色值会被忽略。 */
export function parseColorTokens(css: string): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const match of css.matchAll(/--([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g)) {
    const name = match[1];
    const value = match[2];
    if (name !== undefined && value !== undefined) tokens.set(name, value);
  }
  return tokens;
}

export function thresholdFor(size: ContrastSize): number | undefined {
  if (size === 'body') return 4.5;
  if (size === 'large') return 3;
  return undefined;
}

export function auditPairs(
  tokens: ReadonlyMap<string, string>,
  pairs: readonly ContrastPair[],
): PairAudit[] {
  return pairs.map((pair) => {
    const fg = tokens.get(pair.fg);
    const bg = tokens.get(pair.bg);
    if (fg === undefined) throw new Error(`missing color token --${pair.fg} (${pair.name})`);
    if (bg === undefined) throw new Error(`missing color token --${pair.bg} (${pair.name})`);
    const ratio = contrastRatio(parseHexColor(fg), parseHexColor(bg));
    const threshold = thresholdFor(pair.size);
    return {
      pair,
      ratio,
      threshold,
      passed: threshold === undefined ? undefined : ratio >= threshold,
    };
  });
}
