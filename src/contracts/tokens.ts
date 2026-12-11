/**
 * Deterministic token estimates shared by the context assembler and the model
 * adapter (Issue #47).
 *
 * Text: ASCII ≈ 4 chars/token, non-ASCII ≈ 1 token/char. Images: a lookup table
 * of common frame sizes, derived from the 512-pixel tiling rule
 * (85 + 170 × ceil(width/512) × ceil(height/512)). A size outside the table
 * falls back to the same rule. Estimates are conservative by design; the model
 * adapter calibrates them against provider usage.
 */

const ASCII_CHARS_PER_TOKEN = 4;

/** Image-token lookup for the frame sizes the device layer actually captures. */
const IMAGE_TOKEN_TABLE: Readonly<Record<string, number>> = {
  '512x512': 255,
  '768x768': 425,
  '1024x1024': 765,
  '1280x720': 1105,
  '1366x768': 1105,
  '1600x900': 1445,
  '1920x1080': 2125,
  '2560x1440': 3405,
  '3840x2160': 6805,
};

const TILE_PX = 512;
const IMAGE_BASE_TOKENS = 85;
const IMAGE_TOKENS_PER_TILE = 170;

export function estimateTextTokens(text: string): number {
  let units = 0;
  for (const char of text) {
    units += (char.codePointAt(0) ?? 0) > 0x7f ? 1 : 1 / ASCII_CHARS_PER_TOKEN;
  }
  return Math.ceil(units);
}

/**
 * Estimated vision tokens for one image of `width`×`height` pixels. The table
 * holds the common screen sizes; anything else uses the tiling rule.
 */
export function estimateImageTokens(width: number, height: number): number {
  if (width <= 0 || height <= 0) return 0;
  const exact = IMAGE_TOKEN_TABLE[`${width}x${height}`];
  if (exact !== undefined) return exact;
  const tiles = Math.ceil(width / TILE_PX) * Math.ceil(height / TILE_PX);
  return IMAGE_BASE_TOKENS + IMAGE_TOKENS_PER_TILE * tiles;
}
