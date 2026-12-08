import type { Region } from '../../contracts/common.js';
import type {
  ColorRecognitionResult,
  FeatureRecognitionResult,
  OcrCandidate,
  OcrRecognitionResult,
  RecognitionImage,
  RecognitionRequest,
  RecognitionResult,
  Recognizer,
  TemplateRecognitionResult,
} from '../../contracts/recognition.js';
import { COLOR_TOLERANCE, parseColor } from '../../contracts/recognition.js';

/**
 * 识别端口的绑定层适配器（TRD §5.2、§6.1、§6.7）。
 *
 * 只做映射，不做求值：
 * - `RecognitionRequest` → 绑定层 `run_recognition_direct(type, param, image)`；
 * - 绑定层 `RecoDetail` → `RecognitionResult`，像素矩形在这里换算回 0–1 归一化。
 * 阈值、文本模式、颜色容差的最终判定在 `core/verify/assertions.ts`，本文件不复制语义。
 *
 * 通过构造参数注入 `context`，不在此处加载原生模块；单测用假 context 即可覆盖映射，
 * 不需要初始化绑定层。
 */

export type MaaRecognitionType = 'TemplateMatch' | 'FeatureMatch' | 'ColorMatch' | 'OCR';

export type MaaRect = readonly [x: number, y: number, width: number, height: number];

export type MaaRecognitionEntry = {
  box?: MaaRect;
  score?: number;
  count?: number;
  text?: string;
};

export type MaaRecognitionDetail = {
  hit: boolean;
  box?: MaaRect | null;
  /** `RecoDetailObject` 或组合识别的数组；只读消费，不做假设。 */
  detail?: unknown;
};

/** `maa.Context` 的结构子集；真实 context 可直接传入。 */
export type MaaRecognitionContext = {
  run_recognition_direct(
    type: MaaRecognitionType,
    param: Record<string, unknown>,
    image: ArrayBuffer,
  ): Promise<MaaRecognitionDetail | null>;
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function clampByte(value: number): number {
  return Math.round(clamp(value, 0, 255));
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function abortReason(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? new Error('recognition aborted');
}

function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy.buffer;
}

/** 归一化区域 → 绑定层像素 ROI；至少 1×1，且不越出图像。 */
function toRoi(region: Region, image: RecognitionImage): MaaRect {
  const x = clamp(Math.round(region.x * image.width), 0, Math.max(0, image.width - 1));
  const y = clamp(Math.round(region.y * image.height), 0, Math.max(0, image.height - 1));
  const width = clamp(Math.round(region.width * image.width), 1, Math.max(1, image.width - x));
  const height = clamp(Math.round(region.height * image.height), 1, Math.max(1, image.height - y));
  return [x, y, width, height];
}

/** 绑定层像素矩形 → 归一化区域；非法数值返回 undefined，不产出越界区域。 */
function normalizeBox(
  box: MaaRect | null | undefined,
  image: RecognitionImage,
): Region | undefined {
  if (box === undefined || box === null) return undefined;
  const [x, y, width, height] = box;
  if (![x, y, width, height].every((value) => Number.isFinite(value))) return undefined;
  if (image.width <= 0 || image.height <= 0) return undefined;
  const normalizedX = clamp(x / image.width, 0, 1);
  const normalizedY = clamp(y / image.height, 0, 1);
  return {
    x: normalizedX,
    y: normalizedY,
    width: clamp(width / image.width, 0, 1 - normalizedX),
    height: clamp(height / image.height, 0, 1 - normalizedY),
  };
}

function recognitionType(request: RecognitionRequest): MaaRecognitionType {
  switch (request.kind) {
    case 'template':
      return 'TemplateMatch';
    case 'ocr':
      return 'OCR';
    case 'feature':
      return 'FeatureMatch';
    case 'color':
      return 'ColorMatch';
  }
}

function buildParam(request: RecognitionRequest, roi: MaaRect): Record<string, unknown> {
  switch (request.kind) {
    case 'template':
      return {
        template: [request.templateId],
        threshold: [request.threshold],
        roi,
        order_by: 'Score',
      };
    case 'ocr':
      // 文本匹配由求值器按 mode 判定；这里不把 contains/equals 语义压给绑定层的正则实现。
      return { roi };
    case 'feature':
      return { template: [request.templateId], count: request.count, roi };
    case 'color': {
      const rgb = parseColor(request.color);
      if (rgb === null) {
        throw new Error(`invalid color ${JSON.stringify(request.color)}: expected #RRGGBB`);
      }
      const tolerance = request.tolerance ?? COLOR_TOLERANCE;
      return {
        method: 4,
        lower: [
          [
            clampByte(rgb.r - tolerance),
            clampByte(rgb.g - tolerance),
            clampByte(rgb.b - tolerance),
          ],
        ],
        upper: [
          [
            clampByte(rgb.r + tolerance),
            clampByte(rgb.g + tolerance),
            clampByte(rgb.b + tolerance),
          ],
        ],
        roi,
      };
    }
  }
}

function detailObject(detail: unknown): { all: unknown[]; best: unknown } {
  if (typeof detail !== 'object' || detail === null || Array.isArray(detail)) {
    return { all: [], best: undefined };
  }
  const record = detail as { all?: unknown; best?: unknown };
  return { all: Array.isArray(record.all) ? record.all : [], best: record.best };
}

function asEntry(value: unknown): MaaRecognitionEntry | undefined {
  return typeof value === 'object' && value !== null ? (value as MaaRecognitionEntry) : undefined;
}

function toCandidate(
  entry: MaaRecognitionEntry,
  image: RecognitionImage,
): OcrCandidate | undefined {
  if (typeof entry.text !== 'string') return undefined;
  const candidate: OcrCandidate = { text: entry.text };
  if (typeof entry.score === 'number' && Number.isFinite(entry.score)) {
    candidate.score = clamp(entry.score, 0, 1);
  }
  const box = normalizeBox(entry.box, image);
  if (box !== undefined) candidate.box = box;
  return candidate;
}

function mapResult(
  request: RecognitionRequest,
  detail: MaaRecognitionDetail | null,
  image: RecognitionImage,
  roi: MaaRect,
): RecognitionResult {
  const object = detailObject(detail?.detail);
  const entries = object.all
    .map((value) => asEntry(value))
    .filter((entry): entry is MaaRecognitionEntry => entry !== undefined);
  const best = asEntry(object.best);
  const box = normalizeBox(best?.box ?? detail?.box, image);
  const hit = detail?.hit === true;

  switch (request.kind) {
    case 'template': {
      const result: TemplateRecognitionResult = {
        kind: 'template',
        hit,
        score: clamp(best?.score ?? 0, 0, 1),
      };
      if (box !== undefined) result.box = box;
      return result;
    }
    case 'ocr': {
      const candidates = entries
        .map((entry) => toCandidate(entry, image))
        .filter((candidate): candidate is OcrCandidate => candidate !== undefined);
      const bestCandidate = best === undefined ? undefined : toCandidate(best, image);
      const top = bestCandidate ?? candidates[0];
      const result: OcrRecognitionResult = {
        kind: 'ocr',
        hit: hit && (candidates.length > 0 || bestCandidate !== undefined),
      };
      if (top !== undefined) {
        result.text = top.text;
        if (top.score !== undefined) result.score = top.score;
        if (top.box !== undefined) result.box = top.box;
      }
      if (candidates.length > 0) result.candidates = candidates;
      return result;
    }
    case 'feature': {
      const count =
        typeof best?.count === 'number' && Number.isFinite(best.count)
          ? Math.max(0, Math.trunc(best.count))
          : entries.length;
      const result: FeatureRecognitionResult = { kind: 'feature', hit, count };
      if (box !== undefined) result.box = box;
      return result;
    }
    case 'color': {
      const area = roi[2] * roi[3];
      const count = typeof best?.count === 'number' && Number.isFinite(best.count) ? best.count : 0;
      const result: ColorRecognitionResult = {
        kind: 'color',
        hit,
        score: area > 0 ? clamp(count / area, 0, 1) : 0,
      };
      if (box !== undefined) result.box = box;
      return result;
    }
  }
}

export class MaaRecognizer implements Recognizer {
  constructor(private readonly context: MaaRecognitionContext) {}

  async recognize(
    request: RecognitionRequest,
    image: RecognitionImage,
    signal?: AbortSignal,
  ): Promise<RecognitionResult> {
    if (isAborted(signal)) throw abortReason(signal);

    const roi = toRoi(request.region, image);
    let detail: MaaRecognitionDetail | null;
    try {
      detail = await this.context.run_recognition_direct(
        recognitionType(request),
        buildParam(request, roi),
        toArrayBuffer(image.data),
      );
    } catch (error) {
      if (isAborted(signal)) throw abortReason(signal);
      throw error;
    }
    if (isAborted(signal)) throw abortReason(signal);
    return mapResult(request, detail, image, roi);
  }
}
