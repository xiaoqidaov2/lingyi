#!/usr/bin/env node
/**
 * G0 验收执行器（Issue #9、TRD §6.9、§8.9A）。
 *
 * 默认（无 `--real`）使用 `dist/src/device/mock/mock-device.js` 的 MockDevice 做
 * dry-run：跑通截图、点击、窗口状态与探测链，但 G0 的每条结论仍是 `blocked`，
 * 因为 G0 要求真实参考游戏与真实窗口证据。dry-run 退出码非 0，避免把 Mock 结果
 * 误当成 G0 通过。
 *
 * `--real` 需要真实设备适配器与参考任务 JSON：
 *   node scripts/g0/run-g0.mjs --real \
 *     --reference-task artifacts/g0/reference-task.json \
 *     [--adapter dist/src/device/maa/maa-device.js] \
 *     [--electron-evidence <json>] [--crash-evidence <json>] [--lgpl-record <json>]
 *
 * 真实适配器约定：模块导出 `createDevice()`、默认工厂，或 `MaaDevice` /
 * `RealDevice` / `Win32Device` 类；实例实现 `DevicePort`（src/contracts/device.ts）。
 *
 * 每条证据写 `artifacts/g0/G0-<n>.json`，最后调用 evidence-index.mjs 生成索引。
 * 证据只含时间、窗口摘要、Maa/绑定版本、检查结果与结论，不含 PNG 或真实画面。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeIndex } from './evidence-index.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'artifacts', 'g0');
const MOCK_MODULE = path.join(REPO_ROOT, 'dist', 'src', 'device', 'mock', 'mock-device.js');
const REAL_ADAPTER_CANDIDATES = [
  'dist/src/device/maa/maa-device.js',
  'dist/src/device/maa/real-device.js',
  'dist/src/device/real/real-device.js',
  'dist/src/device/real-device.js',
];

const ITEMS = [
  { id: 'G0-0', title: '参考任务选定' },
  { id: 'G0-1', title: '截图成功且可被断言证明' },
  { id: 'G0-2', title: '点击成功且后置断言成立' },
  { id: 'G0-3', title: '≥2 种后台输入方式可用' },
  { id: 'G0-4', title: '版本锚定' },
  { id: 'G0-5', title: 'anchored_touch 验证或退化' },
  { id: 'G0-6', title: 'Electron 打包后原生依赖可加载' },
  { id: 'G0-7', title: '崩溃/超时/进程退出可捕获' },
  { id: 'G0-8', title: 'LGPL G0 草案' },
  { id: 'G0-9', title: '探测副作用为 0' },
];

const REFERENCE_CRITERIA = [
  'windowedOrBorderlessWithSimpleUi',
  'tenToFortySteps',
  'endpointsAssertable',
  'noHighRiskActions',
  'safeStop',
  'repeatableOrResettable',
  'noRawInputExclusiveFullscreenInjectionOrMemory',
];

const MOCK_GAME_REF = {
  id: 'mock-dry-run',
  version: '0.0.0',
  contentHash: '0'.repeat(64),
};

const MOCK_TARGET = {
  description: 'mock dry-run toggle',
  point: { x: 0.4, y: 0.6 },
  expectChange: [],
  dangerousElementCheck: [],
  recover: { strategy: 'auto' },
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

class G0Blocked extends Error {
  constructor(code, detail) {
    super(detail);
    this.name = 'G0Blocked';
    this.code = code;
    this.detail = detail;
  }
}

function parseArgs(argv) {
  const options = {
    real: false,
    adapter: null,
    referenceTask: null,
    electronEvidence: null,
    crashEvidence: null,
    lgplRecord: null,
    outDir: DEFAULT_OUT_DIR,
    help: false,
  };
  const valueFlags = new Map([
    ['--adapter', 'adapter'],
    ['--reference-task', 'referenceTask'],
    ['--electron-evidence', 'electronEvidence'],
    ['--crash-evidence', 'crashEvidence'],
    ['--lgpl-record', 'lgplRecord'],
    ['--out', 'outDir'],
  ]);
  for (let position = 0; position < argv.length; position += 1) {
    const arg = argv[position];
    if (arg === '--real') {
      options.real = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (valueFlags.has(arg)) {
      const value = argv[position + 1];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      options[valueFlags.get(arg)] = value;
      position += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  options.outDir = path.resolve(REPO_ROOT, options.outDir);
  return options;
}

function usage() {
  return [
    'Usage: node scripts/g0/run-g0.mjs [options]',
    '',
    '  --real                       run against a real device adapter',
    '  --adapter <module>           real adapter module (default: auto-detect dist/src/device/**)',
    '  --reference-task <json>      reference game/task definition (required with --real)',
    '  --electron-evidence <json>   G0-6 evidence (installer hash, smoke exit code)',
    '  --crash-evidence <json>      G0-7 evidence (crash/timeout/zombie checks)',
    '  --lgpl-record <json>         G0-8 evidence (default: compliance/LGPL-COMPLIANCE.json)',
    '  --out <dir>                  evidence directory (default: artifacts/g0)',
    '  --help                       show this help',
  ].join('\n');
}

function nowIso() {
  return new Date().toISOString();
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function versionText(version) {
  if (version === null || typeof version !== 'object') return 'unknown';
  const base = `${version.major}.${version.minor}.${version.patch}`;
  return typeof version.prerelease === 'string' && version.prerelease.length > 0
    ? `${base}-${version.prerelease}`
    : base;
}

function maaVersionOf(capabilities) {
  return {
    framework: capabilities.maaFrameworkVersion,
    frameworkRaw: versionText(capabilities.maaFrameworkVersion),
    piVersion: capabilities.piVersion,
    binding: capabilities.binding,
  };
}

function windowOf(summary) {
  return {
    hwndHex: summary.hwndHex,
    pid: summary.pid,
    title: summary.title,
    className: summary.className,
    processName: summary.processName,
    clientArea: summary.clientArea,
    dpi: summary.dpi,
    minimized: summary.minimized,
  };
}

function baseEvidence(item, context) {
  return {
    schemaVersion: 1,
    issue: 9,
    item: item.id,
    title: item.title,
    status: 'blocked',
    blockedReason: 'real_game_required',
    mode: context.mode,
    recordedAt: nowIso(),
    window: context.window ?? null,
    maaVersion: context.maaVersion ?? null,
    checks: {},
    conclusion: '',
  };
}

function pass(evidence, checks, conclusion) {
  evidence.status = 'passed';
  delete evidence.blockedReason;
  evidence.checks = checks;
  evidence.conclusion = conclusion;
  return evidence;
}

function block(evidence, reason, checks, conclusion) {
  evidence.status = 'blocked';
  evidence.blockedReason = reason;
  evidence.checks = checks;
  evidence.conclusion = conclusion;
  return evidence;
}

function fail(evidence, error, checks, conclusion) {
  evidence.status = 'failed';
  delete evidence.blockedReason;
  evidence.error = error;
  evidence.checks = checks;
  evidence.conclusion = conclusion;
  return evidence;
}

function describeError(error) {
  if (error instanceof Error) {
    const code =
      typeof error.code === 'string'
        ? error.code
        : error.name === 'G0Blocked'
          ? 'blocked'
          : 'error';
    return { code, message: error.message };
  }
  return { code: 'error', message: String(error) };
}

function diffWindowState(before, after) {
  const changes = [];
  if (before.topmost !== after.topmost) changes.push('topmost');
  if (before.zOrderKey !== after.zOrderKey) changes.push('z_order');
  if (before.layered !== after.layered) changes.push('layered');
  if (before.opacity !== after.opacity) changes.push('opacity');
  if (
    before.clientArea.width !== after.clientArea.width ||
    before.clientArea.height !== after.clientArea.height
  ) {
    changes.push('client_area');
  }
  if (before.minimized !== after.minimized) changes.push('minimized');
  if (before.foregroundHwndHex !== after.foregroundHwndHex) changes.push('foreground');
  if (before.cursor.x !== after.cursor.x || before.cursor.y !== after.cursor.y) {
    changes.push('cursor');
  }
  return changes;
}

function prepareOutDir(outDir) {
  mkdirSync(outDir, { recursive: true });
  for (const fileName of readdirSync(outDir)) {
    if (/^G0-\d+\.json$/.test(fileName) || fileName === 'index.json') {
      rmSync(path.join(outDir, fileName), { force: true });
    }
  }
}

function writeEvidence(outDir, evidence) {
  const filePath = path.join(outDir, `${evidence.item}.json`);
  writeFileSync(filePath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  return filePath;
}

function buildProbeCacheKey(context, overrides = {}) {
  return {
    schemaVersion: 1,
    gameProfileRef: context.gameProfileRef,
    exeIdentity: context.binding.exeIdentity ?? { pathStem: context.binding.processName },
    windowClass: context.binding.className,
    windowMode: context.binding.windowMode,
    clientArea: context.binding.clientArea,
    dpi: context.binding.dpi,
    monitorTopologySignature: overrides.monitorTopologySignature ?? 'g0-runner',
    maaFramework: context.capabilities.maaFrameworkVersion,
    piVersion: context.capabilities.piVersion,
    binding: context.capabilities.binding,
    hostIntegrity: overrides.hostIntegrity ?? 'medium',
    gameIntegrity: overrides.gameIntegrity ?? 'medium',
  };
}

/* ------------------------------------------------------------------ contexts */

async function createMockContext() {
  if (!existsSync(MOCK_MODULE)) {
    throw new G0Blocked(
      'mock_device_build_missing',
      `MockDevice build not found at ${path.relative(REPO_ROOT, MOCK_MODULE)}; run npm run build`,
    );
  }
  const module = await import(pathToFileURL(MOCK_MODULE).href);
  if (typeof module.MockDevice !== 'function') {
    throw new G0Blocked(
      'mock_device_contract_mismatch',
      `${path.relative(REPO_ROOT, MOCK_MODULE)} does not export MockDevice`,
    );
  }
  const device = new module.MockDevice({
    acceptedModes: ['post_message', 'send_message_with_window_pos'],
  });
  const capabilities = device.capabilities();
  const windows = await device.listWindows({ gameProfileRef: MOCK_GAME_REF });
  if (windows.length === 0) {
    throw new G0Blocked('mock_window_missing', 'MockDevice returned no window');
  }
  const summary = windows[0];
  const binding = await device.bind({
    gameProfileRef: MOCK_GAME_REF,
    hwndHex: summary.hwndHex,
    expected: { processName: summary.processName, className: summary.className },
  });
  return {
    mode: 'mock-dry-run',
    device,
    capabilities,
    binding,
    gameProfileRef: MOCK_GAME_REF,
    window: windowOf(summary),
    maaVersion: maaVersionOf(capabilities),
  };
}

async function loadRealDevice(options) {
  const candidates = options.adapter
    ? [path.resolve(REPO_ROOT, options.adapter)]
    : REAL_ADAPTER_CANDIDATES.map((candidate) => path.join(REPO_ROOT, candidate));
  const adapterPath = candidates.find((candidate) => existsSync(candidate));
  if (adapterPath === undefined) {
    throw new G0Blocked(
      'real_adapter_missing',
      `no real device adapter found; checked: ${candidates
        .map((candidate) => path.relative(REPO_ROOT, candidate))
        .join(', ')}`,
    );
  }
  const module = await import(pathToFileURL(adapterPath).href);
  if (typeof module.createDevice === 'function') return module.createDevice();
  if (typeof module.default === 'function') return module.default();
  for (const name of ['MaaDevice', 'RealDevice', 'Win32Device']) {
    if (typeof module[name] === 'function') return new module[name]();
  }
  throw new G0Blocked(
    'real_adapter_contract_mismatch',
    `${path.relative(REPO_ROOT, adapterPath)} must export createDevice(), a default factory, or a device class`,
  );
}

function validateReferenceTask(task, filePath) {
  const label = path.basename(filePath);
  if (task === null || typeof task !== 'object' || Array.isArray(task)) {
    throw new G0Blocked('reference_task_invalid', `${label} must contain a JSON object`);
  }
  const profile = task.gameProfile;
  if (
    profile === null ||
    typeof profile !== 'object' ||
    typeof profile.id !== 'string' ||
    typeof profile.version !== 'string' ||
    typeof profile.contentHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(profile.contentHash)
  ) {
    throw new G0Blocked(
      'reference_task_invalid',
      `${label} gameProfile needs id, version and a 64-char hex contentHash`,
    );
  }
  if (typeof task.processName !== 'string' || task.processName.length === 0) {
    throw new G0Blocked('reference_task_invalid', `${label} needs processName`);
  }
  if (
    task.probeTarget === null ||
    typeof task.probeTarget !== 'object' ||
    typeof task.probeTarget.point?.x !== 'number' ||
    typeof task.probeTarget.point?.y !== 'number'
  ) {
    throw new G0Blocked('reference_task_invalid', `${label} needs probeTarget.point {x,y}`);
  }
  return task;
}

function loadReferenceTask(filePath) {
  if (!filePath) {
    throw new G0Blocked(
      'reference_task_not_configured',
      '--real requires --reference-task <json> with gameProfile, processName and probeTarget',
    );
  }
  const fullPath = path.resolve(REPO_ROOT, filePath);
  if (!existsSync(fullPath)) {
    throw new G0Blocked(
      'reference_task_missing',
      `reference task not found: ${path.relative(REPO_ROOT, fullPath)}`,
    );
  }
  return validateReferenceTask(readJson(fullPath), fullPath);
}

async function createRealContext(options) {
  const task = loadReferenceTask(options.referenceTask);
  const device = await loadRealDevice(options);
  const capabilities = device.capabilities();
  const windows = await device.listWindows({
    gameProfileRef: task.gameProfile,
    ...(typeof task.processName === 'string' ? { processName: task.processName } : {}),
    ...(typeof task.windowClass === 'string' ? { className: task.windowClass } : {}),
  });
  if (windows.length === 0) {
    throw new G0Blocked(
      'game_window_not_found',
      `no window matched ${task.processName}; start the reference game and retry`,
    );
  }
  const summary = windows[0];
  const binding = await device.bind({
    gameProfileRef: task.gameProfile,
    hwndHex: summary.hwndHex,
    expected: { processName: summary.processName, className: summary.className },
  });
  return {
    mode: 'real-device',
    device,
    capabilities,
    binding,
    gameProfileRef: task.gameProfile,
    window: windowOf(summary),
    maaVersion: maaVersionOf(capabilities),
    task,
  };
}

/* ------------------------------------------------------------------ dry-run */

async function runMockProbe(context) {
  return context.device.probeInput(
    {
      binding: context.binding,
      cacheKey: buildProbeCacheKey(context, { monitorTopologySignature: 'mock-1920x1080' }),
      target: MOCK_TARGET,
      allowForeground: false,
    },
    undefined,
  );
}

async function runMockItem(item, context, probeState) {
  const evidence = baseEvidence(item, context);
  if (item.id === 'G0-0') {
    return block(
      evidence,
      'reference_task_not_selected',
      { referenceTask: null, criteria: null },
      'dry-run 未选参考游戏；G0-0 需要真实参考任务与 PRD §2.2 七条核对记录',
    );
  }
  if (item.id === 'G0-6') {
    return block(
      evidence,
      'electron_package_not_built',
      { installer: null, smoke: null },
      'dry-run 不构建 Electron 安装包；G0-6 需要安装包哈希与干净 Windows 启动日志',
    );
  }
  if (item.id === 'G0-7') {
    return block(
      evidence,
      'real_device_host_required',
      { killedGame: false, killedHost: false, timeout: false },
      'dry-run 无真实设备宿主；G0-7 需要真实崩溃/超时/进程退出证据',
    );
  }
  if (item.id === 'G0-8') {
    const recordPath = path.join(REPO_ROOT, 'compliance', 'LGPL-COMPLIANCE.json');
    return block(
      evidence,
      'lgpl_draft_missing',
      { record: path.relative(REPO_ROOT, recordPath), exists: existsSync(recordPath) },
      'compliance/LGPL-COMPLIANCE.json 尚未落盘；G0-8 需要字段齐全的 LGPL 草案',
    );
  }

  if (probeState.error !== null) {
    return fail(
      evidence,
      probeState.error,
      { probe: null },
      'Mock 探测链失败；修复 dry-run 后再进入真实 G0',
    );
  }

  if (item.id === 'G0-1') {
    const frame = await context.device.screenshot();
    const png = Buffer.from(frame.data);
    return block(
      evidence,
      'real_game_required',
      {
        captureMs: frame.captureMs,
        width: frame.width,
        height: frame.height,
        contentHash: frame.contentHash,
        pngSignature: png.subarray(0, 8).equals(PNG_SIGNATURE),
        bytes: png.byteLength,
        mockOnly: true,
      },
      'Mock 截图链可用；G0-1 需要真实参考窗口的前后帧断言与非黑帧判定',
    );
  }

  if (item.id === 'G0-2') {
    await context.device.screenshot();
    const before = await context.device.queryWindowState();
    const click = await context.device.click(MOCK_TARGET.point, { mode: 'post_message' });
    const after = await context.device.queryWindowState();
    return block(
      evidence,
      'real_game_required',
      {
        outcome: click.outcome,
        dispatched: click.dispatched,
        dispatchMs: click.dispatchMs,
        unexpectedWindowChanges: diffWindowState(before, after),
        windowStateBefore: before,
        windowStateAfter: after,
      },
      'Mock 点击链可用；G0-2 需要真实安全目标与后置断言',
    );
  }

  if (item.id === 'G0-3') {
    const probe = probeState.probe;
    const acceptedModes = probe.attempts
      .filter((attempt) => attempt.accepted)
      .map((attempt) => attempt.mode);
    return block(
      evidence,
      'real_game_required',
      {
        status: probe.status,
        inputMode: probe.inputMode,
        keyMode: probe.keyMode,
        captureMode: probe.captureMode,
        acceptedModes,
        attempts: probe.attempts,
        mockOnly: true,
      },
      'Mock 探测链跑通；G0-3 需要真实游戏上 ≥2 种后台方式的接受率证据',
    );
  }

  if (item.id === 'G0-4') {
    return block(
      evidence,
      'real_api_signature_verification_required',
      {
        frameworkVersion: context.capabilities.maaFrameworkVersion,
        frameworkRaw: versionText(context.capabilities.maaFrameworkVersion),
        piVersion: context.capabilities.piVersion,
        binding: context.capabilities.binding,
        windowsBuild: context.capabilities.windowsBuild,
        captureModes: context.capabilities.captureModes,
        inputModes: context.capabilities.inputModes,
        apiSignatureCheck: 'not_recorded',
      },
      'Mock 能力声明可读；G0-4 需要真实绑定层四段版本与 API 签名核对',
    );
  }

  if (item.id === 'G0-5') {
    const probe = probeState.probe;
    return block(
      evidence,
      'anchored_touch_real_window_required',
      {
        anchoredTouchAvailability: context.capabilities.anchoredTouchAvailability,
        anchoredTouchUnavailableReason: context.capabilities.anchoredTouchUnavailableReason ?? null,
        probeAnchoredTouch: probe.anchoredTouch,
        anchoredTouchSideEffect: probe.anchoredTouchSideEffect ?? null,
      },
      'Mock 无真实 Z-order/不透明度变化；G0-5 需要真实窗口验证或退化链证据',
    );
  }

  if (item.id === 'G0-9') {
    const probe = probeState.probe;
    const unexpected = probe.attempts.flatMap((attempt) =>
      attempt.unexpectedWindowChanges.map((change) => `${attempt.mode}:${change}`),
    );
    return block(
      evidence,
      'real_probe_evidence_required',
      {
        attempts: probe.attempts,
        unexpectedWindowChanges: unexpected,
        residualCount: unexpected.length,
        mockOnly: true,
      },
      'Mock 探测副作用为 0；G0-9 需要汇总真实 G0-2/G0-3/G0-5 探测',
    );
  }

  return block(evidence, 'not_implemented', {}, `no dry-run check for ${item.id}`);
}

/* --------------------------------------------------------------------- real */

async function runRealProbe(context) {
  const task = context.task;
  return context.device.probeInput(
    {
      binding: context.binding,
      cacheKey: buildProbeCacheKey(context, {
        monitorTopologySignature: task.monitorTopologySignature,
        hostIntegrity: task.hostIntegrity,
        gameIntegrity: task.gameIntegrity,
      }),
      target: task.probeTarget,
      allowForeground: task.allowForeground === true,
    },
    undefined,
  );
}

function readEvidenceFile(explicitPath, fallbackPath) {
  const candidate = explicitPath ?? fallbackPath;
  if (typeof candidate !== 'string' || candidate.length === 0) return null;
  const fullPath = path.resolve(REPO_ROOT, candidate);
  if (!existsSync(fullPath)) return null;
  try {
    return { path: path.relative(REPO_ROOT, fullPath), data: readJson(fullPath) };
  } catch {
    return { path: path.relative(REPO_ROOT, fullPath), data: null };
  }
}

function hasText(value) {
  return typeof value === 'string' && value.length > 0;
}

async function runRealItem(item, context, probeState, options) {
  const evidence = baseEvidence(item, context);
  const task = context.task;

  if (item.id === 'G0-0') {
    const criteria = task.criteria ?? {};
    const failedCriteria = REFERENCE_CRITERIA.filter((key) => criteria[key] !== true);
    const steps = Array.isArray(task.steps) ? task.steps.length : 0;
    const checks = {
      gameProfile: task.gameProfile,
      criteria,
      failedCriteria,
      steps,
      stepsInRange: steps >= 10 && steps <= 40,
    };
    if (failedCriteria.length === 0 && steps >= 10 && steps <= 40) {
      return pass(
        evidence,
        checks,
        `参考任务 ${task.gameProfile.id} 满足七条标准且步骤数 ${steps}`,
      );
    }
    return block(
      evidence,
      'reference_task_criteria_incomplete',
      checks,
      `参考任务未满足七条标准或步骤数不在 10–40：${failedCriteria.join(', ') || 'steps'}`,
    );
  }

  if (item.id === 'G0-6') {
    const file = readEvidenceFile(options.electronEvidence, task.evidence?.electron);
    if (file === null || file.data === null) {
      return block(
        evidence,
        'electron_package_evidence_missing',
        { evidence: file?.path ?? null },
        'G0-6 需要 --electron-evidence 或 reference-task evidence.electron',
      );
    }
    const data = file.data;
    const checks = {
      evidence: file.path,
      installerSha256: data.installerSha256 ?? null,
      smokeExitCode: data.smokeExitCode ?? null,
      capabilitiesVersion: data.capabilitiesVersion ?? null,
    };
    const ok =
      hasText(data.installerSha256) &&
      data.smokeExitCode === 0 &&
      data.capabilitiesVersion === versionText(context.capabilities.maaFrameworkVersion);
    if (ok) return pass(evidence, checks, 'Electron 安装包冒烟通过且原生能力版本一致');
    return block(evidence, 'electron_package_evidence_incomplete', checks, 'G0-6 证据字段不完整');
  }

  if (item.id === 'G0-7') {
    const file = readEvidenceFile(options.crashEvidence, task.evidence?.crash);
    if (file === null || file.data === null) {
      return block(
        evidence,
        'crash_evidence_missing',
        { evidence: file?.path ?? null },
        'G0-7 需要 --crash-evidence 或 reference-task evidence.crash',
      );
    }
    const data = file.data;
    const checks = {
      evidence: file.path,
      killedGame: data.killedGame === true,
      killedHost: data.killedHost === true,
      timeout: data.timeout === true,
      upperState: data.upperState ?? null,
      zombieProcesses: data.zombieProcesses ?? null,
      traceRetained: data.traceRetained === true,
    };
    const ok =
      checks.killedGame &&
      checks.killedHost &&
      checks.timeout &&
      (data.upperState === 'failed' || data.upperState === 'aborted') &&
      data.zombieProcesses === 0 &&
      checks.traceRetained;
    if (ok) return pass(evidence, checks, '崩溃、宿主退出与超时均被上层捕获且无僵尸进程');
    return block(evidence, 'crash_evidence_incomplete', checks, 'G0-7 证据未证明全部故障点');
  }

  if (item.id === 'G0-8') {
    const file = readEvidenceFile(
      options.lgplRecord,
      task.evidence?.lgpl ?? 'compliance/LGPL-COMPLIANCE.json',
    );
    if (file === null || file.data === null) {
      return block(
        evidence,
        'lgpl_draft_missing',
        { evidence: file?.path ?? null },
        'G0-8 需要字段齐全的 LGPL 草案',
      );
    }
    const data = file.data;
    const fields = [
      'distributionPath',
      'integrationForm',
      'sourceProvision',
      'replacementVerification',
    ];
    const missingFields = fields.filter((field) => !hasText(data[field]));
    const checks = { evidence: file.path, fields, missingFields };
    if (missingFields.length === 0) {
      return pass(evidence, checks, 'LGPL G0 草案字段齐全');
    }
    return block(
      evidence,
      'lgpl_draft_incomplete',
      checks,
      `LGPL 草案缺字段：${missingFields.join(', ')}`,
    );
  }

  if (probeState.error !== null) {
    return fail(
      evidence,
      probeState.error,
      { probe: null },
      '真实探测失败；修复设备适配器或参考任务后重跑',
    );
  }

  const probe = probeState.probe;

  if (item.id === 'G0-1') {
    let screenshot;
    try {
      screenshot = await context.device.screenshot();
    } catch (error) {
      return fail(evidence, describeError(error), { probe }, '截图调用失败');
    }
    const png = Buffer.from(screenshot.data);
    const beforeHash = probe.before?.frame.sha256 ?? null;
    const afterHash = probe.after?.frame.sha256 ?? null;
    const checks = {
      captureMs: screenshot.captureMs,
      width: screenshot.width,
      height: screenshot.height,
      contentHash: screenshot.contentHash,
      pngSignature: png.subarray(0, 8).equals(PNG_SIGNATURE),
      bytes: png.byteLength,
      beforeHash,
      afterHash,
      frameChanged: beforeHash !== null && afterHash !== null && beforeHash !== afterHash,
      assertionStatus: probe.status,
    };
    if (checks.pngSignature && checks.frameChanged && probe.status === 'verified') {
      return pass(evidence, checks, '截图可解码、前后帧哈希变化且断言通过');
    }
    return block(evidence, 'screenshot_assertion_not_proven', checks, '截图未被断言证明');
  }

  if (item.id === 'G0-2') {
    const accepted = probe.attempts.find((attempt) => attempt.accepted);
    const checks = {
      status: probe.status,
      inputMode: probe.inputMode,
      acceptedMode: accepted?.mode ?? null,
      unexpectedWindowChanges: accepted?.unexpectedWindowChanges ?? null,
      beforeWindow: probe.before?.window ?? null,
      afterWindow: probe.after?.window ?? null,
    };
    if (
      probe.status === 'verified' &&
      accepted !== undefined &&
      accepted.unexpectedWindowChanges.length === 0
    ) {
      return pass(evidence, checks, '点击后置断言成立且窗口状态无非预期变化');
    }
    return block(evidence, 'click_post_assertion_failed', checks, '点击未被后置断言证明');
  }

  if (item.id === 'G0-3') {
    const acceptedBackground = [
      ...new Set(
        probe.attempts
          .filter((attempt) => attempt.accepted && attempt.mode !== 'foreground')
          .map((attempt) => attempt.mode),
      ),
    ];
    const foregroundOnly =
      acceptedBackground.length === 0 && probe.attempts.some((attempt) => attempt.accepted);
    const checks = {
      status: probe.status,
      acceptedBackground,
      acceptedKeyModes: probe.keyMode === 'unverified' ? [] : [probe.keyMode],
      attempts: probe.attempts,
    };
    if (acceptedBackground.length >= 2) {
      return pass(evidence, checks, `≥2 种后台方式被断言证明：${acceptedBackground.join(', ')}`);
    }
    if (foregroundOnly) {
      return block(
        evidence,
        'foreground_only_user_decision_required',
        checks,
        '仅前台方式可用；按 TRD §8.2 需要用户决定',
      );
    }
    return block(
      evidence,
      'insufficient_background_modes',
      checks,
      `后台方式不足 2 种：${acceptedBackground.join(', ') || 'none'}`,
    );
  }

  if (item.id === 'G0-4') {
    const version = context.capabilities.maaFrameworkVersion;
    const checks = {
      frameworkVersion: version,
      frameworkRaw: versionText(version),
      piVersion: context.capabilities.piVersion,
      binding: context.capabilities.binding,
      windowsBuild: context.capabilities.windowsBuild,
      captureModes: context.capabilities.captureModes,
      inputModes: context.capabilities.inputModes,
      apiSignatures: task.apiSignatures ?? null,
    };
    const versionOk =
      Number.isInteger(version?.major) &&
      Number.isInteger(version?.minor) &&
      Number.isInteger(version?.patch) &&
      hasText(context.capabilities.binding?.version) &&
      hasText(context.capabilities.windowsBuild);
    const signaturesOk =
      task.apiSignatures !== null &&
      typeof task.apiSignatures === 'object' &&
      Object.keys(task.apiSignatures).length > 0;
    if (versionOk && signaturesOk) {
      return pass(evidence, checks, '四段版本可读且 API 签名核对有记录');
    }
    return block(
      evidence,
      'api_signature_record_missing',
      checks,
      '版本可读但 API 签名核对记录缺失',
    );
  }

  if (item.id === 'G0-5') {
    const checks = {
      anchoredTouchAvailability: context.capabilities.anchoredTouchAvailability,
      anchoredTouchUnavailableReason: context.capabilities.anchoredTouchUnavailableReason ?? null,
      probeAnchoredTouch: probe.anchoredTouch,
      anchoredTouchSideEffect: probe.anchoredTouchSideEffect ?? null,
      degradedChainVerified: task.degradedChainVerified === true,
    };
    if (probe.anchoredTouch === 'verified') {
      return pass(evidence, checks, 'anchored_touch 在真实窗口验证通过');
    }
    if (probe.anchoredTouch === 'unavailable' && task.degradedChainVerified === true) {
      return pass(evidence, checks, 'anchored_touch 不可用，退化链已验证');
    }
    return block(
      evidence,
      'anchored_touch_not_verified',
      checks,
      'anchored_touch 既未验证通过，也无已完成的退化链证据',
    );
  }

  if (item.id === 'G0-9') {
    const unexpected = probe.attempts.flatMap((attempt) =>
      attempt.unexpectedWindowChanges.map((change) => `${attempt.mode}:${change}`),
    );
    const flash = probe.anchoredTouchSideEffect;
    const flashResidual = flash?.flashObserved === true && !flash.recovered;
    const checks = {
      attempts: probe.attempts,
      unexpectedWindowChanges: unexpected,
      residualCount: unexpected.length,
      flashObserved: flash?.flashObserved ?? false,
      flashRecovered: flash?.recovered ?? null,
      flashResidual,
    };
    if (probe.status === 'verified' && unexpected.length === 0 && !flashResidual) {
      return pass(evidence, checks, '探测前后无非预期变化，闪烁已恢复');
    }
    return block(
      evidence,
      'probe_side_effects_detected',
      checks,
      `探测残留 ${unexpected.length} 项，闪烁残留 ${flashResidual ? '是' : '否'}`,
    );
  }

  return block(evidence, 'not_implemented', {}, `no real check for ${item.id}`);
}

/* --------------------------------------------------------------------- main */

async function collect(items, runner) {
  const evidence = [];
  for (const item of items) {
    evidence.push(await runner(item));
  }
  return evidence;
}

function writeBlockedAll(options, blocked) {
  prepareOutDir(options.outDir);
  const evidence = ITEMS.map((item) => {
    const entry = {
      schemaVersion: 1,
      issue: 9,
      item: item.id,
      title: item.title,
      status: 'blocked',
      blockedReason: blocked.code,
      mode: options.real ? 'real-device' : 'mock-dry-run',
      recordedAt: nowIso(),
      window: null,
      maaVersion: null,
      checks: { detail: blocked.detail },
      conclusion: `G0 未执行：${blocked.detail}`,
    };
    writeEvidence(options.outDir, entry);
    return entry;
  });
  return evidence;
}

function emitSummary(options, evidence, index, extra = {}) {
  const summary = {
    total: evidence.length,
    passed: evidence.filter((entry) => entry.status === 'passed').length,
    blocked: evidence.filter((entry) => entry.status === 'blocked').length,
    failed: evidence.filter((entry) => entry.status === 'failed').length,
  };
  const ok = summary.total === ITEMS.length && summary.passed === ITEMS.length;
  process.stdout.write(
    `${JSON.stringify(
      {
        ok,
        mode: options.real ? 'real-device' : 'mock-dry-run',
        outDir: path.relative(REPO_ROOT, options.outDir),
        indexPath: path.relative(REPO_ROOT, path.join(options.outDir, 'index.json')),
        items: evidence.map((entry) => ({
          item: entry.item,
          status: entry.status,
          blockedReason: entry.blockedReason ?? null,
          conclusion: entry.conclusion,
        })),
        summary,
        index: index === null ? null : { complete: index.complete, summary: index.summary },
        ...extra,
        exitCode: ok ? 0 : 1,
      },
      null,
      2,
    )}\n`,
  );
  return ok ? 0 : 1;
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(
      `${JSON.stringify(
        {
          ok: false,
          errors: [
            { code: 'usage', message: error instanceof Error ? error.message : String(error) },
          ],
          usage: usage(),
        },
        null,
        2,
      )}\n`,
    );
    return 2;
  }

  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }

  let context;
  try {
    context = options.real ? await createRealContext(options) : await createMockContext();
  } catch (error) {
    const blocked =
      error instanceof G0Blocked
        ? { code: error.code, detail: error.detail }
        : { code: 'environment_error', detail: describeError(error).message };
    const evidence = writeBlockedAll(options, blocked);
    let index;
    try {
      index = writeIndex(options.outDir, path.join(options.outDir, 'index.json'));
    } catch (indexError) {
      process.stderr.write(
        `${JSON.stringify(
          {
            ok: false,
            errors:
              indexError instanceof Error && Array.isArray(indexError.details)
                ? indexError.details
                : [{ code: 'index_failed', message: String(indexError) }],
          },
          null,
          2,
        )}\n`,
      );
    }
    return emitSummary(options, evidence, index ?? null, {
      blockedEnvironment: blocked,
    });
  }

  prepareOutDir(options.outDir);

  const probeState = { probe: null, error: null };
  try {
    probeState.probe = await (context.mode === 'mock-dry-run'
      ? runMockProbe(context)
      : runRealProbe(context));
  } catch (error) {
    probeState.error = describeError(error);
  }

  const runner =
    context.mode === 'mock-dry-run'
      ? (item) => runMockItem(item, context, probeState)
      : (item) => runRealItem(item, context, probeState, options);

  const evidence = await collect(ITEMS, runner);
  for (const entry of evidence) writeEvidence(options.outDir, entry);

  let index;
  try {
    index = writeIndex(options.outDir, path.join(options.outDir, 'index.json'));
  } catch (error) {
    process.stderr.write(
      `${JSON.stringify(
        {
          ok: false,
          errors:
            error instanceof Error && Array.isArray(error.details)
              ? error.details
              : [{ code: 'index_failed', message: String(error) }],
        },
        null,
        2,
      )}\n`,
    );
    return 1;
  }

  return emitSummary(options, evidence, index ?? null);
}

const invokedPath = process.argv[1];
const isMain =
  invokedPath !== undefined && pathToFileURL(path.resolve(invokedPath)).href === import.meta.url;

if (isMain) {
  process.exitCode = await main();
}
