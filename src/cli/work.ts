import { createHash } from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { ERROR, LingyiError } from '../contracts/errors.js';
import type { Clock } from '../core/loop/ports.js';
import { deriveHistoryLayer, modelTurnSummarizer } from '../core/session/history.js';
import type { WorkSession } from '../core/session/work-session.js';
import { beginWorkRound, finishWorkRound, WorkSessionStore } from '../core/session/work-session.js';
import { type CreatedWorkPorts, createWorkPorts, runWorkComposition } from './composition.js';
import { eventPrinter } from './run.js';

/**
 * `lingyi work`：没有游戏窗口的工作区 run（TRD §3.9A、Issue #44）。
 *
 * 一轮 = 一次 `runLoop`；同一个 `--session` 的多轮共享 `work/sessions.json`，
 * 下一轮从这里派生历史（目标、结论、该轮 Trace 的工具摘要），不绑定窗口、
 * 不需要游戏 exe 或 profile。
 */

export type WorkCommandArgs = {
  readonly argv: readonly string[];
  readonly root: string;
};

type Flags = Map<string, string>;

type WorkOptions = {
  workspace: string;
  dataRoot: string;
  sessionId: string;
  goal: string;
  resumeRunId?: string;
  allowRoots: string[];
  allowExecutables: string[];
  modelId: string;
  baseUrl?: string;
  apiKeyFile?: string;
  endpointId?: string;
  maxSteps: number;
  maxDurationMs: number;
  maxTokens: number;
  modelTimeoutMs: number;
  unattended: boolean;
  allowDangerous: boolean;
  foreground: boolean;
};

const USAGE = `usage: lingyi work --workspace <dir> --goal <text> [options]

required
  --workspace <dir>         folder the run operates in (the first allowed root)
  --goal <text>             what this round should achieve

session
  --session <id>            continue this work session (default: work-<workspace-hash>)
  --data-root <dir>         frames, traces and checkpoints (default: <workspace>/.lingyi)

resume
  --resume <runId>          rebuild that work run from its newest checkpoint
                            (same --workspace/--data-root/--session and goal as the original)

tooling
  --allow-root <dir>        additional allowed root (repeatable; workspace is always one)
  --allow-executable <path> executable launchApp may start (repeatable; default: none)
  --allow-dangerous         grant dangerous actions (writes, patches, shell) for this run;
                            without it, no confirmation channel exists and they are refused
  --unattended              deny dangerous actions (same effect as the default)
  --foreground              allow osClick/osKey to act on the foreground window

model (OpenAI-compatible endpoint)
  --model <auto|id>         model id (default: auto)
  --base-url <url>          endpoint base URL
  --api-key-file <file>     read the API key from a file
  --endpoint-id <id>        local endpoint id used in the model profile

budget
  --max-steps <n>           step budget (default 20)
  --max-duration-ms <n>     duration budget (default 1800000)
  --max-tokens <n>          token budget (default 400000)
  --model-timeout-ms <n>    one model call timeout (default 30000)
`;

class UsageError extends Error {}

function requireFlag(flags: Flags, name: string): string {
  const value = flags.get(name);
  if (value === undefined || value === 'true' || value.length === 0) {
    throw new UsageError(`缺少 --${name}`);
  }
  return value;
}

function optionalFlag(flags: Flags, name: string): string | undefined {
  const value = flags.get(name);
  return value === undefined || value === 'true' ? undefined : value;
}

function positiveInt(flags: Flags, name: string, fallback: number): number {
  const raw = optionalFlag(flags, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new UsageError(`--${name} must be a positive integer, got ${raw}`);
  }
  return value;
}

function parseArgs(argv: readonly string[]): WorkOptions {
  const flags: Flags = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === '--help' || arg === '-h') {
      throw new UsageError('help');
    }
    if (!arg.startsWith('--')) throw new UsageError(`unexpected argument: ${arg}`);
    const body = arg.slice(2);
    const equals = body.indexOf('=');
    if (equals >= 0) {
      flags.set(body.slice(0, equals), body.slice(equals + 1));
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      flags.set(body, 'true');
      continue;
    }
    flags.set(body, value);
    index += 1;
  }

  const workspace = path.resolve(requireFlag(flags, 'workspace'));
  const goal = requireFlag(flags, 'goal');
  const dataRoot = path.resolve(
    optionalFlag(flags, 'data-root') ?? path.join(workspace, '.lingyi'),
  );
  const hash = createHash('sha256').update(workspace).digest('hex').slice(0, 12);
  const sessionId = optionalFlag(flags, 'session') ?? `work-${hash}`;
  // Flags is a Map, so repeated flags are re-scanned from the raw argv.
  const allowRoots: string[] = [];
  const allowExecutables: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--allow-root' && argv[index + 1] !== undefined) {
      allowRoots.push(path.resolve(argv[index + 1] as string));
    }
    if (argv[index] === '--allow-executable' && argv[index + 1] !== undefined) {
      allowExecutables.push(argv[index + 1] as string);
    }
  }
  if (allowRoots.length === 0) allowRoots.push(workspace);
  const baseUrl = optionalFlag(flags, 'base-url');
  const apiKeyFile = optionalFlag(flags, 'api-key-file');
  const endpointId = optionalFlag(flags, 'endpoint-id');
  const resumeRaw = flags.get('resume');
  if (resumeRaw !== undefined && (resumeRaw === 'true' || resumeRaw.length === 0)) {
    throw new UsageError('--resume needs a value');
  }

  return {
    workspace,
    dataRoot,
    sessionId,
    goal,
    ...(resumeRaw === undefined ? {} : { resumeRunId: resumeRaw }),
    allowRoots,
    allowExecutables,
    modelId: optionalFlag(flags, 'model') ?? 'auto',
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(apiKeyFile === undefined ? {} : { apiKeyFile }),
    ...(endpointId === undefined ? {} : { endpointId }),
    maxSteps: positiveInt(flags, 'max-steps', 20),
    maxDurationMs: positiveInt(flags, 'max-duration-ms', 1_800_000),
    maxTokens: positiveInt(flags, 'max-tokens', 400_000),
    modelTimeoutMs: positiveInt(flags, 'model-timeout-ms', 30_000),
    unattended: flags.has('unattended'),
    allowDangerous: flags.has('allow-dangerous'),
    foreground: flags.has('foreground'),
  };
}

function newSession(sessionId: string, goal: string, at: string): WorkSession {
  return {
    sessionId,
    title: goal.slice(0, 60),
    createdAt: at,
    updatedAt: at,
    items: [],
    runs: [],
    runExtras: {},
  };
}

type OpenGoalItem = Extract<WorkSession['items'][number], { kind: 'user_goal' }>;

/**
 * The trailing `user_goal` with no conclusion yet: the round a crashed process
 * left open. Mirrors how `deriveHistoryTurns` pairs goals and conclusions.
 */
function openGoalOf(session: WorkSession): OpenGoalItem | undefined {
  let open: OpenGoalItem | undefined;
  for (const item of session.items) {
    if (item.kind === 'user_goal') open = item;
    else if (item.kind === 'agent_conclusion') open = undefined;
  }
  return open;
}

export async function commandWork(args: WorkCommandArgs): Promise<number> {
  let options: WorkOptions;
  try {
    options = parseArgs(args.argv);
  } catch (error) {
    if (error instanceof UsageError) {
      if (error.message === 'help') {
        console.log(USAGE);
        return 0;
      }
      console.error(`[lingyi] ${error.message}\n`);
      console.error(USAGE);
      return 2;
    }
    throw error;
  }

  const clock: Clock = { now: () => Date.now() };
  const store = new WorkSessionStore(options.dataRoot);
  const existing = await store.load(options.sessionId);
  const session =
    existing ?? newSession(options.sessionId, options.goal, new Date(clock.now()).toISOString());
  const startedAt = new Date(clock.now()).toISOString();
  const openGoal = existing === undefined ? undefined : openGoalOf(existing);
  let withGoal: WorkSession;
  let messageId: string;
  if (options.resumeRunId !== undefined && openGoal !== undefined) {
    // Resume continues the interrupted round: no duplicate user item, and the
    // conclusion pairs with the goal the crashed process left open.
    if (openGoal.text !== options.goal) {
      throw new LingyiError(
        ERROR.CONTRACT_PARAM_INVALID,
        `--goal ${JSON.stringify(options.goal)} does not match the interrupted round ${JSON.stringify(openGoal.text)}`,
      );
    }
    messageId = openGoal.itemId;
    withGoal = session;
  } else {
    messageId = `work-msg-${clock.now().toString(36)}-${session.items.length + 1}`;
    withGoal = beginWorkRound(session, {
      goal: options.goal,
      itemId: messageId,
      at: startedAt,
    });
    await store.save(withGoal);
  }

  try {
    const printer = eventPrinter();
    const created: CreatedWorkPorts = await createWorkPorts({
      dataRoot: options.dataRoot,
      allowRoots: options.allowRoots,
      allowedExecutables: options.allowExecutables,
      model: {
        ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
        ...(options.apiKeyFile === undefined ? {} : { apiKeyFile: options.apiKeyFile }),
        ...(options.endpointId === undefined ? {} : { endpointId: options.endpointId }),
        modelId: options.modelId,
      },
      events: printer,
      clock,
      unattended: options.unattended,
      foreground: options.foreground,
      ...(options.allowDangerous ? { confirm: async (): Promise<boolean> => true } : {}),
    });

    const history = await deriveHistoryLayer({
      session: withGoal,
      currentGoalItemId: messageId,
      summarize: modelTurnSummarizer(created.ports.model, options.modelTimeoutMs),
    });

    const controller = new AbortController();
    process.once('SIGINT', () => {
      console.log('\ninterrupt: cancelling the run');
      controller.abort();
    });

    const outcome = await runWorkComposition({
      config: {
        dataRoot: options.dataRoot,
        workspaceRoot: options.workspace,
        allowedRoots: options.allowRoots,
        goal: options.goal,
        sessionId: options.sessionId,
        ...(options.resumeRunId === undefined ? {} : { runId: options.resumeRunId, resume: true }),
        budget: {
          maxSteps: options.maxSteps,
          maxDurationMs: options.maxDurationMs,
          maxTokens: options.maxTokens,
        },
        modelProfileId: created.ports.model.profile.id,
        modelTimeoutMs: options.modelTimeoutMs,
        history,
      },
      ports: created.ports,
      signal: controller.signal,
    });

    const endedAt = new Date(clock.now()).toISOString();
    const summary =
      outcome.result.terminal === 'Done'
        ? '工作完成（未验证）：done 已结束本轮'
        : `工作结束：${outcome.result.terminal}${
            outcome.result.reason === undefined ? '' : `（${outcome.result.reason}）`
          }`;
    const concluded = finishWorkRound(withGoal, {
      runId: outcome.result.runId,
      startedAt,
      terminal: outcome.result.terminal,
      summary,
      tracePath: outcome.tracePath,
      endedAt,
    });
    await store.save(concluded);

    console.log('\nresult');
    console.log(`  ${'runId'.padEnd(16)} ${outcome.result.runId}`);
    console.log(`  ${'terminal'.padEnd(16)} ${outcome.result.terminal}`);
    console.log(`  ${'reason'.padEnd(16)} ${outcome.result.reason ?? '(none)'}`);
    console.log(`  ${'steps'.padEnd(16)} ${outcome.result.steps}`);
    console.log(`  ${'modelCalls'.padEnd(16)} ${outcome.result.modelCalls}`);
    console.log(`  ${'workspace'.padEnd(16)} ${outcome.workspace.root}`);
    console.log(`  ${'trace'.padEnd(16)} ${outcome.tracePath}`);
    console.log(`  ${'checkpoints'.padEnd(16)} ${outcome.checkpointRoot}`);
    console.log(`  ${'session'.padEnd(16)} ${options.sessionId}`);
    console.log(`  ${'resumedFrom'.padEnd(16)} ${outcome.result.resumedFrom ?? '(not a resume)'}`);
    console.log(`  ${'events'.padEnd(16)} ${printer.count}`);

    return outcome.result.terminal === 'Done' ? 0 : 1;
  } catch (error) {
    // A rejected resume never reached the loop: keep the interrupted round
    // open so the user can fix the checkpoint/workspace and retry.
    if (options.resumeRunId !== undefined) throw error;
    // A round that never produced a conclusion would mis-pair with the next
    // round's conclusion in history; close it explicitly as Failed.
    const endedAt = new Date(clock.now()).toISOString();
    const message = error instanceof Error ? error.message : String(error);
    const failed = finishWorkRound(withGoal, {
      runId: `work-failed-${clock.now().toString(36)}`,
      startedAt,
      terminal: 'Failed',
      summary: `工作运行失败：${message}`,
      endedAt,
    });
    await store.save(failed);
    throw error;
  }
}
