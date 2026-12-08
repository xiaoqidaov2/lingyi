import { createHash } from 'node:crypto';

/**
 * 可执行载荷的规范化 JSON 与内容哈希（TRD §3.15、§5.6）。
 *
 * 规则：对象键按字典序排序；省略 `undefined`，保留 `null`；数组顺序保持不变；
 * 坐标保留 4 位小数、时长按 100ms 量化、阈值保留 2 位小数。输出 UTF-8、无 BOM、
 * 无换行。其余数值字段保持原样，因此编译器必须先把时间戳、模型原文、费用与展示
 * 名称等评审元数据排除在可执行载荷之外。
 *
 * 数组顺序不做排序：调用方必须给出确定性顺序，否则同一语义会得到不同哈希。
 */

export type CanonicalJson =
  | null
  | boolean
  | number
  | string
  | CanonicalJson[]
  | { [key: string]: CanonicalJson };

/** 坐标（0–1 归一化）保留的小数位；估算值，待 G2 校准（TRD §5.12 待决 2）。 */
export const COORDINATE_DECIMALS = 4;

/** 时长量化步长（毫秒）。 */
export const DURATION_QUANTUM_MS = 100;

/** 断言阈值保留的小数位。 */
export const THRESHOLD_DECIMALS = 2;

/** 语义上是坐标或几何量的字段名（0–1 归一化）。 */
const COORDINATE_KEYS: Readonly<Record<string, true>> = {
  x: true,
  y: true,
  width: true,
  height: true,
  dx: true,
  dy: true,
};

/** 语义上是时长的字段名（毫秒）。步数、计数、重试次数不在此列。 */
const DURATION_KEYS: Readonly<Record<string, true>> = {
  timeoutMs: true,
  durationMs: true,
  baseMs: true,
  maxMs: true,
  pollIntervalMs: true,
  elapsedMs: true,
};

/** 语义上是比例阈值/覆盖率的字段名（0–1）。 */
const THRESHOLD_KEYS: Readonly<Record<string, true>> = {
  threshold: true,
  ratio: true,
};

/**
 * 定点四舍五入。结果是普通 JS number；`-0` 归一为 `0`，便于稳定比较。
 */
export function roundTo(value: number, decimals: number): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`cannot round a non-finite number: ${value}`);
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 15) {
    throw new RangeError('decimals must be an integer between 0 and 15');
  }
  const scale = 10 ** decimals;
  const rounded = Math.round(value * scale) / scale;
  if (!Number.isFinite(rounded)) {
    throw new RangeError(`rounding overflowed a finite number: ${value}`);
  }
  return rounded === 0 ? 0 : rounded;
}

/**
 * 把时长量化到最近的 `quantumMs` 整数倍。正时长不会被量化成 0（0ms 超时在契约中非法）。
 */
export function quantizeDurationMs(value: number, quantumMs: number = DURATION_QUANTUM_MS): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`cannot quantize a non-finite duration: ${value}`);
  }
  if (!Number.isInteger(quantumMs) || quantumMs < 1) {
    throw new RangeError('quantumMs must be a positive integer');
  }
  const rounded = Math.round(value / quantumMs) * quantumMs;
  if (value > 0 && rounded === 0) return quantumMs;
  return rounded === 0 ? 0 : rounded;
}

function normalizeFieldNumber(key: string | undefined, value: number): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`non-finite numbers are not canonical JSON: ${value}`);
  }
  if (key === undefined) return value;
  if (COORDINATE_KEYS[key] === true) return roundTo(value, COORDINATE_DECIMALS);
  if (DURATION_KEYS[key] === true) return quantizeDurationMs(value);
  if (THRESHOLD_KEYS[key] === true) return roundTo(value, THRESHOLD_DECIMALS);
  return value;
}

function toCanonical(value: unknown, key: string | undefined, stack: Set<object>): CanonicalJson {
  if (value === null) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return normalizeFieldNumber(key, value);
  if (typeof value !== 'object') {
    throw new TypeError(`unsupported value in canonical JSON: ${typeof value}`);
  }
  if (stack.has(value)) {
    throw new TypeError('circular reference is not canonical JSON');
  }
  stack.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item, index) => {
        if (item === undefined) {
          throw new TypeError(`undefined array item at index ${index} is not canonical JSON`);
        }
        return toCanonical(item, undefined, stack);
      });
    }
    const prototype = Object.getPrototypeOf(value) as unknown;
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('only plain objects are canonical JSON');
    }
    const source = value as Record<string, unknown>;
    const out: { [key: string]: CanonicalJson } = {};
    for (const name of Object.keys(source).sort()) {
      const entry = source[name];
      if (entry === undefined) continue;
      out[name] = toCanonical(entry, name, stack);
    }
    return out;
  } finally {
    stack.delete(value);
  }
}

/** 深拷贝为规范化 JSON 值：键排序、数值按字段语义规范化。 */
export function canonicalize(value: unknown): CanonicalJson {
  return toCanonical(value, undefined, new Set());
}

/** 规范化 JSON 文本：UTF-8、无 BOM、无换行、键已排序。 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

/** 小写十六进制 sha256。 */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * 可执行哈希：`sha256(canonical JSON of 可执行字段)`。两次编译等价当且仅当哈希相同
 * （§5.6、LY-05）。
 */
export function executableHash(payload: unknown): string {
  return sha256Hex(canonicalJson(payload));
}
