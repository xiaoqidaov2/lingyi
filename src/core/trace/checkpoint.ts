import { readdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { ERROR, LingyiError } from '../../contracts/errors.js';
import { type RunCheckpoint, runCheckpointSchema } from '../../contracts/run.js';
import type { CheckpointStore } from '../loop/ports.js';
import { assertSafeSegment, isErrnoCode, writeFileAtomic } from './fs-utils.js';

/** TRD §9.3: keep the newest three checkpoints per run. */
const RETAINED_CHECKPOINTS = 3;

const CHECKPOINT_FILE = /^(\d+)\.json$/;

/**
 * Atomic checkpoint store (TRD §4.6, §9.1, §9.3).
 *
 * Layout: `<root>/checkpoints/<runId>/<seq>.json`, one immutable file per commit,
 * written as `<seq>.json.tmp-<uuid>` and renamed into place. A reader therefore
 * always sees a complete document, a crash never damages the previous one, and
 * the newest three are kept for diagnosis.
 */
export class FileCheckpointStore implements CheckpointStore {
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  async write(checkpoint: RunCheckpoint): Promise<void> {
    const parsed = runCheckpointSchema.safeParse(checkpoint);
    if (!parsed.success) {
      throw new LingyiError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `checkpoint does not match the contract: ${parsed.error.issues
          .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    const value = parsed.data;
    const directory = this.directoryFor(value.runId);
    await writeFileAtomic(path.join(directory, `${value.seq}.json`), `${JSON.stringify(value)}\n`);
    await this.prune(directory);
  }

  /** Newest checkpoint for the run; `null` only when the run has none. */
  async read(runId: string): Promise<RunCheckpoint | null> {
    const directory = this.directoryFor(runId);
    const seqs = await this.listSeqs(directory);
    const newest = seqs.at(-1);
    if (newest === undefined) return null;

    const target = path.join(directory, `${newest}.json`);
    let text: string;
    try {
      text = await readFile(target, 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return null;
      throw error;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (cause) {
      throw new LingyiError(
        ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
        `checkpoint ${runId}@${newest} is not valid JSON`,
        { cause },
      );
    }

    const parsed = runCheckpointSchema.safeParse(raw);
    if (!parsed.success) {
      throw new LingyiError(
        ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
        `checkpoint ${runId}@${newest} does not match the contract: ${parsed.error.issues
          .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    if (parsed.data.runId !== runId) {
      throw new LingyiError(
        ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
        `checkpoint file ${target} belongs to run ${parsed.data.runId}`,
      );
    }
    return parsed.data;
  }

  private directoryFor(runId: string): string {
    assertSafeSegment(runId, 'runId');
    return path.join(this.root, 'checkpoints', runId);
  }

  /** Committed seq numbers, ascending. Missing directory means no checkpoints. */
  private async listSeqs(directory: string): Promise<number[]> {
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return [];
      throw error;
    }
    const seqs: number[] = [];
    for (const entry of entries) {
      const match = CHECKPOINT_FILE.exec(entry);
      if (match?.[1] !== undefined) seqs.push(Number(match[1]));
    }
    return seqs.sort((left, right) => left - right);
  }

  /**
   * Best effort: the checkpoint is already committed, so housekeeping failure
   * must not report the write as failed. Leftovers are swept on the next write.
   */
  private async prune(directory: string): Promise<void> {
    const seqs = await this.listSeqs(directory);
    const excess = seqs.slice(0, Math.max(0, seqs.length - RETAINED_CHECKPOINTS));
    for (const seq of excess) {
      await unlink(path.join(directory, `${seq}.json`)).catch(() => undefined);
    }
  }
}
