import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { StableFrame } from '../../src/contracts/device.js';
import { stableFrameSchema } from '../../src/contracts/device.js';
import { encodePng } from '../verify/png-fixture.js';

/** 冷启动就绪门（Issue #31）的测试帧。 */

export const READINESS_FRAME_WIDTH = 96;
export const READINESS_FRAME_HEIGHT = 54;

function stableFrameOf(rgba: Uint8Array): StableFrame {
  const data = new Uint8Array(
    encodePng({
      width: READINESS_FRAME_WIDTH,
      height: READINESS_FRAME_HEIGHT,
      rgba,
      colorType: 2,
    }),
  );
  return stableFrameSchema.parse({
    data,
    mime: 'image/png',
    width: READINESS_FRAME_WIDTH,
    height: READINESS_FRAME_HEIGHT,
    space: 'screenshot',
    mode: 'frame_pool',
    capturedAt: new Date(0).toISOString(),
    captureMs: 0,
    contentHash: createHash('sha256').update(data).digest('hex'),
    stable: false,
    observedChange: false,
    polls: 1,
    elapsedMs: 0,
  });
}

/** 上深下浅的竖向渐变：结构上非纯色，和纯色黑屏区分得开。 */
export function gradientFrame(top: number, bottom: number): StableFrame {
  const rgba = new Uint8Array(READINESS_FRAME_WIDTH * READINESS_FRAME_HEIGHT * 4);
  for (let y = 0; y < READINESS_FRAME_HEIGHT; y += 1) {
    const value = Math.round(top + ((bottom - top) * y) / Math.max(1, READINESS_FRAME_HEIGHT - 1));
    for (let x = 0; x < READINESS_FRAME_WIDTH; x += 1) {
      const offset = (y * READINESS_FRAME_WIDTH + x) * 4;
      rgba[offset] = value;
      rgba[offset + 1] = value;
      rgba[offset + 2] = value;
      rgba[offset + 3] = 255;
    }
  }
  return stableFrameOf(rgba);
}

/**
 * 黑底 + 中间一小块亮斑：模拟启动序列里只有一小块内容的画面
 * （实测的公司 logo、描边动画）。整版变化占比很小，但确实不是菜单。
 */
export function patchFrame(luma: number): StableFrame {
  const rgba = new Uint8Array(READINESS_FRAME_WIDTH * READINESS_FRAME_HEIGHT * 4);
  for (let y = 18; y < 36; y += 1) {
    for (let x = 33; x < 63; x += 1) {
      const offset = (y * READINESS_FRAME_WIDTH + x) * 4;
      rgba[offset] = luma;
      rgba[offset + 1] = luma;
      rgba[offset + 2] = luma;
      rgba[offset + 3] = 255;
    }
  }
  return stableFrameOf(rgba);
}

/** 手工时钟：只有截图推进它，等待逻辑的每一步都可复算。 */
export function manualClock(): { now(): number; advance(ms: number): void } {
  let current = 0;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
  };
}

/**
 * 假设备：按顺序返回帧，每次截图推进时钟 `pollMs`。
 * 用尽后停在最后一帧，模拟「画面之后不再变化」。
 */
export function readinessDevice(
  clock: { now(): number; advance(ms: number): void },
  frames: readonly StableFrame[],
  pollMs = 400,
): {
  readonly frames: readonly StableFrame[];
  readonly calls: number[];
  screenshotStable(): Promise<StableFrame>;
} {
  const calls: number[] = [];
  return {
    frames,
    calls,
    async screenshotStable(): Promise<StableFrame> {
      const index = Math.min(calls.length, frames.length - 1);
      calls.push(index);
      clock.advance(pollMs);
      const frame = frames[index];
      assert.ok(frame !== undefined, 'readinessDevice needs at least one frame');
      return frame;
    },
  };
}
