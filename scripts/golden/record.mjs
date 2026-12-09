#!/usr/bin/env node
/**
 * GOLDEN-REF 录制器（TRD §8.4「Golden Trace」、§5.10A）。
 *
 * 把一次人工操作录成可编译的 `Trace`：每次点击前截一帧、点击后截一帧并跑后置断言，
 * 逐步写进 `Trace.steps`。帧内容寻址落在 `artifacts/golden-ref/frames/`，
 * 原始截帧**不进公开仓库**（PRD §10.3）；仓库只留 manifest 与哈希。
 *
 * 用法：
 *   node scripts/golden/record.mjs --list
 *   node scripts/golden/record.mjs --hwnd 0x000A1B2C --out artifacts/golden-ref
 *   node scripts/golden/record.mjs --hwnd 0x... --script <steps.json> --out artifacts/golden-ref
 *
 * `--script` 是人工写的步骤表，形如：
 *   [{ "name": "open settings", "point": { "x": 0.397, "y": 0.5 },
 *      "expectChange": [{ "kind": "pixel", "mode": "point", "color": "#ffffff",
 *                         "region": {"x":0,"y":0,"width":1,"height":1},
 *                         "point": {"x":0.5,"y":0.5} }] }]
 *
 * 约束（PRD §8.3）：
 *   - 只走 `WindowsDevice` 的公开 `DevicePort` 方法，不读内存、不注入进程。
 *   - 每步都记录 before/after 帧与断言结果；断言不成立时该步 `status: 'failed'`。
 *   - 不写 `expectedExecutableHash`：那是 `accept:compile` 的职责。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEVICE_MODULE = path.join(REPO_ROOT, 'dist', 'src', 'device', 'windows', 'windows-device.js');
const FRAME_STORE_MODULE = path.join(REPO_ROOT, 'dist', 'src', 'core', 'trace', 'frame-store.js');
const VERIFY_MODULE = path.join(REPO_ROOT, 'dist', 'src', 'core', 'verify', 'assertions.js');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

function usage() {
  console.error(`Usage:
  node scripts/golden/record.mjs --list
  node scripts/golden/record.mjs --hwnd <hex> --out <dir> [--script <steps.json>]
  node scripts/golden/record.mjs --hwnd <hex> --out <dir> --step x=0.4,y=0.6 --step x=0.5,y=0.7`);
  process.exit(2);
}

async function loadModule(file) {
  if (!(await import('node:fs')).existsSync(file)) {
    console.error(`[record] missing build output: ${file}\n         run \`npm run build\` first`);
    process.exit(2);
  }
  return import(pathToFileURL(file).href);
}

function stepsFromArgs() {
  const raw = [];
  for (let i = 0; i < process.argv.length; i += 1) {
    if (process.argv[i] === '--step') raw.push(process.argv[i + 1]);
  }
  if (raw.length === 0) return undefined;
  return raw.map((spec, index) => {
    const pairs = Object.fromEntries(
      spec.split(',').map((part) => {
        const [k, v] = part.split('=');
        return [k, Number(v)];
      }),
    );
    if (!Number.isFinite(pairs.x) || !Number.isFinite(pairs.y)) {
      console.error(`[record] --step ${spec} needs x=<0..1>,y=<0..1>`);
      process.exit(2);
    }
    return { name: `step ${index + 1}`, point: { x: pairs.x, y: pairs.y } };
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const deviceMod = await loadModule(DEVICE_MODULE);

  const device = new deviceMod.WindowsDevice({});

  const profilePath = path.join(REPO_ROOT, 'docs', 'g0-evidence', 'game-profile.json');
  const profile = JSON.parse(readFileSync(profilePath, 'utf8'));
  const gameProfileRef = {
    id: profile.id,
    version: profile.version,
    contentHash: profile.contentHash,
  };

  if (args.list === true) {
    const windows = await device.listWindows({ gameProfileRef, includeMinimized: false });
    console.log(JSON.stringify(windows, null, 2));
    return;
  }

  if (typeof args.hwnd !== 'string' || typeof args.out !== 'string') usage();

  const steps =
    (typeof args.script === 'string' ? JSON.parse(readFileSync(args.script, 'utf8')) : undefined) ??
    stepsFromArgs();
  if (steps === undefined || steps.length === 0) usage();

  // 终点断言是编译的硬前提（TRD §5.6：缺 goal → TRACE_INSUFFICIENT/goal_not_verified）。
  // 录制时由人给出：--goal-file <json> 或 --goal '<json>'。
  const goal = (() => {
    if (typeof args['goal-file'] === 'string') {
      return JSON.parse(readFileSync(args['goal-file'], 'utf8'));
    }
    if (typeof args.goal === 'string') return JSON.parse(args.goal);
    return undefined;
  })();
  // `--no-goal` records a step trace without a goal: useful for driving the game
  // while exploring, but such a trace cannot compile (TRACE_INSUFFICIENT).
  if (goal === undefined && args['no-goal'] !== true) {
    console.error(
      '[record] --goal or --goal-file is required: a trace without goalAssertions cannot compile. ' +
        'Pass --no-goal if you only need the frames.',
    );
    process.exit(2);
  }

  const outDir = path.resolve(args.out);
  const frameDir = path.join(outDir, 'frames');
  mkdirSync(frameDir, { recursive: true });

  const binding = await device.bind({ gameProfileRef, hwndHex: args.hwnd });
  console.log(
    `[record] bound ${binding.className} pid=${binding.pid} client=${binding.clientArea.width}x${binding.clientArea.height}`,
  );

  const frameStoreMod = await loadModule(FRAME_STORE_MODULE);
  const verifyMod = await loadModule(VERIFY_MODULE);
  const store = new frameStoreMod.FileFrameStore(frameDir);
  // 录制只用 pixel 断言（不依赖识别引擎），所以给一个会明确报错的替身：
  // 一旦有人写 template/ocr 断言，失败信息直接指出该改用 --script 里的 pixel。
  const recognizer = {
    async recognize(request) {
      throw new Error(
        `record.mjs only supports pixel assertions; got a ${request.kind} request. ` +
          'Use pixel assertions for recording, or run the full engine with a real recognizer.',
      );
    },
  };
  const evaluator = verifyMod.createAssertionEvaluator({
    recognizer,
    clock: { now: () => Date.now() },
  });

  const traceSteps = [];
  const startedAt = new Date().toISOString();
  let firstFrameMode;

  for (let index = 0; index < steps.length; index += 1) {
    const spec = steps[index];
    const stepStarted = Date.now();
    const before = await device.screenshot();
    firstFrameMode ??= before.mode;
    const beforeRef = await store.put(before);

    const dispatch = await device.click(spec.point, { mode: spec.inputMode ?? 'post_message' });
    if (dispatch.outcome !== 'sent') {
      console.error(
        `[record] step ${index + 1}: dispatch ${dispatch.outcome} (${dispatch.errorCode ?? 'no code'})`,
      );
    }

    // 给界面一点稳定时间，再截后置帧。
    await device.wait(spec.settleMs ?? 400);
    const after = await device.screenshot();
    const afterRef = await store.put(after);

    let assertionResults = [];
    let status = dispatch.outcome === 'sent' ? 'success' : 'failed';
    if (Array.isArray(spec.expectChange) && spec.expectChange.length > 0) {
      const evaluation = await evaluator.evaluate({
        assertions: spec.expectChange,
        frame: after,
        timeoutMs: spec.timeoutMs ?? 2000,
        signal: new AbortController().signal,
      });
      assertionResults = evaluation.results;
      if (!evaluation.passed) status = 'failed';
    }

    traceSteps.push({
      seq: index + 1,
      startedAt: new Date(stepStarted).toISOString(),
      durationMs: Date.now() - stepStarted,
      beforeFrame: beforeRef,
      afterFrame: afterRef,
      action: {
        kind: 'tap',
        target: { strategy: 'normalized', x: spec.point.x, y: spec.point.y },
        // `until` is what the compiler turns into the step's postconditions
        // (compile.ts postconditionsFor). Without it a click has no observable
        // postcondition and the compiler rejects with postcondition_missing.
        ...(Array.isArray(spec.expectChange) && spec.expectChange.length > 0
          ? { until: spec.expectChange }
          : {}),
        sideEffect: spec.sideEffect ?? 'reversible',
        ...(spec.reason === undefined ? {} : { reason: spec.reason }),
      },
      assertionResults,
      status,
    });
    console.log(
      `[record] step ${index + 1}/${steps.length} ${status} (${Date.now() - stepStarted}ms)`,
    );
  }

  const envFingerprint = {
    schemaVersion: 1,
    gameProfileRef,
    exeIdentity: profile.exeIdentity,
    windowClass: binding.className,
    windowMode: binding.windowMode,
    clientArea: binding.clientArea,
    dpi: binding.dpi,
    screenshotSpace: {
      width: traceSteps[0].beforeFrame.width,
      height: traceSteps[0].beforeFrame.height,
    },
    // FrameRef has no `mode`; the live Frame does, and it is already one of
    // captureModeSchema's values, so record the first frame's real mode.
    captureMode: firstFrameMode,
    displayHandleResolution: 'matched',
    monitorTopologySignature: 'recorded',
    contentProtected: false,
    inputMode: 'post_message',
    maaFrameworkVersion: { major: 5, minor: 14, patch: 2 },
    piVersion: '5.14.2',
    binding: { package: '@maaxyz/maa-node', version: '5.14.2' },
    hostIntegrity: 'medium',
    gameIntegrity: 'high',
    windowsBuild: os.release(),
    recordedAt: new Date().toISOString(),
  };

  const failed = traceSteps.filter((step) => step.status !== 'success').length;
  const trace = {
    schemaVersion: 1,
    traceId: `golden-ref-${Date.now().toString(36)}`,
    source: 'recording',
    gameProfileRef,
    ...(goal === undefined
      ? {}
      : {
          goal: {
            text: goal.text ?? 'golden reference recording',
            taskGoalType: goal.taskGoalType ?? 'reference',
            goalAssertions: goal.goalAssertions,
          },
        }),
    env: envFingerprint,
    startedAt,
    endedAt: new Date().toISOString(),
    result: failed === 0 ? 'success' : 'failure',
    steps: traceSteps,
    modelCalls: [],
    userMarks: [],
    retention: { pinned: true, referencePins: ['GOLDEN-REF'] },
  };

  const tracePath = path.join(outDir, 'trace.json');
  writeFileSync(tracePath, `${JSON.stringify(trace, null, 2)}\n`, 'utf8');

  // 只写清单，不写期望哈希（那是 accept:compile 的职责）。
  const manifest = {
    goldenVersion: 1,
    traceId: trace.traceId,
    source: 'reference_recording',
    schemaVersion: 1,
    compilerVersion: '1.0.0',
    traceSha256: createHash('sha256').update(JSON.stringify(trace)).digest('hex'),
    frameSha256: [
      ...new Set(traceSteps.flatMap((step) => [step.beforeFrame.sha256, step.afterFrame.sha256])),
    ],
    envFingerprint,
    sanitization: 'masked',
    expectedExecutableHash: null,
    recordedAt: new Date().toISOString(),
    note: 'expectedExecutableHash is filled in by hand from accept:compile output; never written automatically',
  };
  writeFileSync(
    path.join(outDir, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );

  console.log(`[record] wrote ${tracePath}`);
  console.log(`[record] ${traceSteps.length} steps, ${failed} failed, frames in ${frameDir}`);
  if (failed > 0) {
    console.error(
      '[record] some steps failed their postcondition; the trace is still written for inspection',
    );
    process.exit(1);
  }
}

main().catch((error) => {
  console.error('[record] failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
