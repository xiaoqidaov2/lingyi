import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { raceAbort } from '../../src/core/loop/loop.js';

/**
 * `raceAbort` 的取消语义（GUI 走查缺陷 #2 的回归测试）。
 *
 * 真实设备在收到取消后会以 `DEVICE_CANCELLED` 拒绝一个仍在等待的调用；如果
 * `raceAbort` 在信号已中止时直接 `reject(abortError())` 而不碰底层 promise，
 * 那条迟到的拒绝就没有监听者，Node 以 `unhandledRejection` 结束进程。
 *
 * 三件事必须同时成立：
 *   1. 信号已中止：调用方立刻拿到 AbortError；
 *   2. 信号已中止：底层 promise 迟到的拒绝不能变成未处理拒绝；
 *   3. 信号未中止：调用方拿到底层原来的错误，不被包装。
 */

type Deferred<T> = {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
};

function deferred<T>(): Deferred<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  return { promise, resolve, reject };
}

/** 让出事件循环，给 Node 机会在微任务清空后触发 unhandledRejection。 */
async function flush(): Promise<void> {
  await tick();
  await tick();
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

test('raceAbort rejects with AbortError when the signal is already aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  const deviceCall = deferred<number>();

  const raced = raceAbort(deviceCall.promise, controller.signal);
  await assert.rejects(raced, isAbortError);

  // 设备取消比 abort 晚到；调用方早已返回，这条拒绝只能被吞掉。
  deviceCall.reject(Object.assign(new Error('device cancelled'), { code: 'DEVICE_CANCELLED' }));
  await flush();
});

test('a late device rejection after abort is not an unhandled rejection', async () => {
  const controller = new AbortController();
  controller.abort();
  const deviceCall = deferred<void>();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const raced = raceAbort(deviceCall.promise, controller.signal);
    await assert.rejects(raced, isAbortError);

    deviceCall.reject(Object.assign(new Error('device cancelled'), { code: 'DEVICE_CANCELLED' }));
    await flush();

    assert.deepEqual(unhandled, [], 'the late device rejection must be consumed');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('raceAbort keeps the original rejection when the signal is live', async () => {
  const controller = new AbortController();
  const deviceCall = deferred<number>();
  const original = new Error('dispatch failed');

  const raced = raceAbort(deviceCall.promise, controller.signal);
  deviceCall.reject(original);

  await assert.rejects(raced, (error: unknown) => error === original);
});

test('an abort after the call started still wins and consumes the late rejection', async () => {
  const controller = new AbortController();
  const deviceCall = deferred<number>();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const raced = raceAbort(deviceCall.promise, controller.signal);
    controller.abort();
    await assert.rejects(raced, isAbortError);

    deviceCall.reject(Object.assign(new Error('device cancelled'), { code: 'DEVICE_CANCELLED' }));
    await flush();

    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
