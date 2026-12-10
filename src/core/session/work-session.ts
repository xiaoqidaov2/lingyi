import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { TerminalState } from '../../contracts/common.js';
import { ERROR, LingyiError } from '../../contracts/errors.js';
import { isErrnoCode, writeFileAtomic } from '../trace/fs-utils.js';

/**
 * The CLI's work-session record (TRD §3.9A rule 9): each run is one round of the
 * same session, stored so the next round can derive history from it.
 *
 * It mirrors the GUI session shape (`items` / `runExtras`) without depending on
 * the main process; the GUI keeps its own `sessions.json`.
 */

export const WORK_SESSION_SCHEMA_VERSION = 1;

/** Start one round: a `user_goal` item opens it; history is derived up to this id. */
export function beginWorkRound(
  session: WorkSession,
  args: { goal: string; itemId: string; at: string },
): WorkSession {
  return {
    ...session,
    items: [
      ...session.items,
      { kind: 'user_goal', itemId: args.itemId, text: args.goal, at: args.at },
    ],
    updatedAt: args.at,
  };
}

/** Close one round: append the conclusion and the Trace pointer history reads. */
export function finishWorkRound(
  session: WorkSession,
  args: {
    runId: string;
    startedAt: string;
    terminal: TerminalState;
    summary: string;
    tracePath?: string;
    endedAt: string;
  },
): WorkSession {
  return {
    ...session,
    items: [
      ...session.items,
      {
        kind: 'agent_conclusion',
        itemId: `work-concl-${args.runId}`,
        runId: args.runId,
        terminal: args.terminal,
        summary: args.summary,
        at: args.endedAt,
      },
    ],
    runs: [
      ...session.runs,
      {
        runId: args.runId,
        startedAt: args.startedAt,
        terminal: args.terminal,
        ...(args.tracePath === undefined ? {} : { tracePath: args.tracePath }),
      },
    ],
    runExtras: {
      ...session.runExtras,
      [args.runId]: {
        startedAt: args.startedAt,
        ...(args.tracePath === undefined ? {} : { terminated: { tracePath: args.tracePath } }),
      },
    },
    updatedAt: args.endedAt,
  };
}

export type WorkSessionItem =
  | { kind: 'user_goal'; itemId: string; text: string; at: string }
  | {
      kind: 'agent_conclusion';
      itemId: string;
      runId: string;
      terminal: TerminalState;
      summary: string;
      at: string;
    }
  | {
      kind: 'system_notice';
      itemId: string;
      severity: 'info' | 'warning' | 'error';
      text: string;
      at: string;
    };

export type WorkSessionRun = {
  runId: string;
  startedAt: string;
  terminal?: TerminalState;
  tracePath?: string;
};

export type WorkSessionRunExtras = {
  startedAt: string;
  /** The round's Trace location; history evidence derives from it. */
  terminated?: { tracePath?: string };
};

export type WorkSession = {
  sessionId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  items: WorkSessionItem[];
  runs: WorkSessionRun[];
  runExtras: Record<string, WorkSessionRunExtras>;
};

type WorkSessionsFile = {
  schemaVersion: typeof WORK_SESSION_SCHEMA_VERSION;
  updatedAt: string;
  sessions: WorkSession[];
};

export class WorkSessionStore {
  readonly filePath: string;

  constructor(dataRoot: string) {
    this.filePath = path.join(path.resolve(dataRoot), 'work', 'sessions.json');
  }

  /** One session by id, or `undefined` when the file or the session is absent. */
  async load(sessionId: string): Promise<WorkSession | undefined> {
    const sessions = await this.loadAll();
    return sessions.find((session) => session.sessionId === sessionId);
  }

  /** Insert or replace one session, preserving the others. */
  async save(session: WorkSession): Promise<void> {
    const sessions = await this.loadAll();
    const index = sessions.findIndex((entry) => entry.sessionId === session.sessionId);
    if (index >= 0) sessions[index] = session;
    else sessions.push(session);
    const file: WorkSessionsFile = {
      schemaVersion: WORK_SESSION_SCHEMA_VERSION,
      updatedAt: session.updatedAt,
      sessions,
    };
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFileAtomic(this.filePath, `${JSON.stringify(file, null, 2)}\n`);
  }

  private async loadAll(): Promise<WorkSession[]> {
    let text: string;
    try {
      text = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return [];
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (cause) {
      throw new LingyiError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `work session file ${this.filePath} is not valid JSON`,
        { cause },
      );
    }
    if (
      typeof raw !== 'object' ||
      raw === null ||
      (raw as WorkSessionsFile).schemaVersion !== WORK_SESSION_SCHEMA_VERSION ||
      !Array.isArray((raw as WorkSessionsFile).sessions)
    ) {
      throw new LingyiError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `work session file ${this.filePath} has an unsupported shape or version`,
      );
    }
    return (raw as WorkSessionsFile).sessions;
  }
}
