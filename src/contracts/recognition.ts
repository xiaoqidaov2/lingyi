import { z } from 'zod';
import { regionSchema } from './common.js';

/**
 * 识别端口契约（TRD §5.2、§5.10A、§6.1）。
 *
 * 与识别引擎无关：请求与结果只使用 0–1 归一化区域（相对截图空间），
 * 不出现像素绝对坐标。像素 ↔ 归一化的换算属于适配层，不越过本契约。
 *
 * 颜色格式裁定（TRD §5.10A 要求每类断言定义颜色格式与容差，原文未冻结）：
 * - 颜色写作 `#RRGGBB`：必须带 `#`，恰好六位十六进制，大小写不敏感；
 * - 匹配判据为逐通道绝对差的最大值 ≤ `COLOR_TOLERANCE`（16，0–255 标度）。
 * 该裁定随 Issue #17 落地；修改它必须同时改本常量与版本化文档。
 */

export const COLOR_TOLERANCE = 16;

export type Rgb = { r: number; g: number; b: number };

/** 解析 `#RRGGBB`；格式不符返回 null，不做猜测或补位。 */
export function parseColor(input: string): Rgb | null {
  if (!/^#[0-9a-fA-F]{6}$/.test(input)) return null;
  const value = Number.parseInt(input.slice(1), 16);
  return { r: (value >> 16) & 0xff, g: (value >> 8) & 0xff, b: value & 0xff };
}

/** 逐通道最大绝对差 ≤ tolerance（闭区间）视为同色。 */
export function isColorMatch(a: Rgb, b: Rgb, tolerance = COLOR_TOLERANCE): boolean {
  return (
    Math.abs(a.r - b.r) <= tolerance &&
    Math.abs(a.g - b.g) <= tolerance &&
    Math.abs(a.b - b.b) <= tolerance
  );
}

/** 归一化为小写 `#rrggbb`，用于诊断文本。 */
export function formatColor(color: Rgb): string {
  const hex = (value: number): string => value.toString(16).padStart(2, '0');
  return `#${hex(color.r)}${hex(color.g)}${hex(color.b)}`;
}

/* ------------------------------------------------------------------ requests */

const templateRecognitionRequestSchema = z.strictObject({
  kind: z.literal('template'),
  templateId: z.string().min(1),
  region: regionSchema,
  threshold: z.number().min(0).max(1),
});

const ocrRecognitionRequestSchema = z.strictObject({
  kind: z.literal('ocr'),
  text: z.string().min(1),
  mode: z.enum(['contains', 'equals', 'regex']),
  region: regionSchema,
  threshold: z.number().min(0).max(1).optional(),
});

const featureRecognitionRequestSchema = z.strictObject({
  kind: z.literal('feature'),
  templateId: z.string().min(1),
  region: regionSchema,
  count: z.number().int().positive(),
});

const colorRecognitionRequestSchema = z.strictObject({
  kind: z.literal('color'),
  region: regionSchema,
  color: z.string().min(1),
  tolerance: z.number().int().min(0).max(255).optional(),
});

export const recognitionRequestSchema = z.discriminatedUnion('kind', [
  templateRecognitionRequestSchema,
  ocrRecognitionRequestSchema,
  featureRecognitionRequestSchema,
  colorRecognitionRequestSchema,
]);

export type TemplateRecognitionRequest = z.infer<typeof templateRecognitionRequestSchema>;
export type OcrRecognitionRequest = z.infer<typeof ocrRecognitionRequestSchema>;
export type FeatureRecognitionRequest = z.infer<typeof featureRecognitionRequestSchema>;
export type ColorRecognitionRequest = z.infer<typeof colorRecognitionRequestSchema>;
export type RecognitionRequest = z.infer<typeof recognitionRequestSchema>;

/* ------------------------------------------------------------------- results */

const templateRecognitionResultSchema = z.strictObject({
  kind: z.literal('template'),
  hit: z.boolean(),
  score: z.number().min(0).max(1),
  box: regionSchema.optional(),
});

export const ocrCandidateSchema = z.strictObject({
  text: z.string(),
  score: z.number().min(0).max(1).optional(),
  box: regionSchema.optional(),
});

export type OcrCandidate = z.infer<typeof ocrCandidateSchema>;

const ocrRecognitionResultSchema = z.strictObject({
  kind: z.literal('ocr'),
  /** 识别到至少一段文本；文本是否满足断言由求值器按 mode 判定。 */
  hit: z.boolean(),
  text: z.string().optional(),
  score: z.number().min(0).max(1).optional(),
  box: regionSchema.optional(),
  /** 区域内全部文本候选，按识别引擎给出的顺序；求值器自行挑选。 */
  candidates: z.array(ocrCandidateSchema).optional(),
});

const featureRecognitionResultSchema = z.strictObject({
  kind: z.literal('feature'),
  hit: z.boolean(),
  count: z.number().int().nonnegative(),
  box: regionSchema.optional(),
});

const colorRecognitionResultSchema = z.strictObject({
  kind: z.literal('color'),
  hit: z.boolean(),
  /** 区域内匹配像素占比 0–1。 */
  score: z.number().min(0).max(1),
  box: regionSchema.optional(),
});

export const recognitionResultSchema = z.discriminatedUnion('kind', [
  templateRecognitionResultSchema,
  ocrRecognitionResultSchema,
  featureRecognitionResultSchema,
  colorRecognitionResultSchema,
]);

export type TemplateRecognitionResult = z.infer<typeof templateRecognitionResultSchema>;
export type OcrRecognitionResult = z.infer<typeof ocrRecognitionResultSchema>;
export type FeatureRecognitionResult = z.infer<typeof featureRecognitionResultSchema>;
export type ColorRecognitionResult = z.infer<typeof colorRecognitionResultSchema>;
export type RecognitionResult = z.infer<typeof recognitionResultSchema>;

/* ---------------------------------------------------------------------- port */

/** 识别输入帧：PNG 字节与截图像素尺寸；尺寸用于归一化换算，不参与识别语义。 */
export type RecognitionImage = {
  data: Uint8Array;
  width: number;
  height: number;
};

/** 注入式识别端口；实现不得越过 contracts 的归一化坐标系。 */
export interface Recognizer {
  recognize(
    request: RecognitionRequest,
    image: RecognitionImage,
    signal?: AbortSignal,
  ): Promise<RecognitionResult>;
}
