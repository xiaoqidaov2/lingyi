import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { ToolArtifactRef } from '../../contracts/model.js';
import { isInsideAllowedRoots } from '../loop/host-guard.js';
import type { ArtifactStore } from '../loop/ports.js';
import { assertSafeSegment, writeFileAtomic } from './fs-utils.js';

export type FileArtifactStoreOptions = {
  /**
   * The run's allowed roots — the same array the host policy fences with. Empty
   * or omitted: artifacts are human-readable only (`relPath`, no `readPath`).
   */
  readonly readableRoots?: readonly string[];
};

/**
 * Full tool output store (Issue #46, #79). Layout:
 *
 *   <dataRoot>/tool-results/<runId>/<stepId>/<name>
 *
 * The model only sees a bounded, tail-preserving excerpt; the trace and a human
 * reviewer can open the artifact by its data-root-relative path. Names are
 * constrained to single safe path segments so a tool never chooses the path.
 *
 * `readPath` is an absolute path the model can hand back to `readFile`. It is
 * omitted unless the artifact passes both fences `readFile` will apply: the
 * lexical allowed-root check on the declared root and containment of the
 * `realpath` in that root's `realpath` — never offer a path the executor rejects.
 */
export class FileArtifactStore implements ArtifactStore {
  readonly root: string;
  private readonly readableRoots: readonly { declared: string; canonical: string }[];

  constructor(root: string, options: FileArtifactStoreOptions = {}) {
    this.root = path.resolve(root);
    this.readableRoots = (options.readableRoots ?? []).map((readable) => {
      const declared = path.resolve(readable);
      try {
        return { declared, canonical: realpathSync.native(declared) };
      } catch {
        return { declared, canonical: declared };
      }
    });
  }

  async put(args: {
    runId: string;
    stepId: string;
    name: string;
    content: string;
  }): Promise<ToolArtifactRef> {
    assertSafeSegment(args.runId, 'runId');
    assertSafeSegment(args.stepId, 'stepId');
    assertSafeSegment(args.name, 'artifact name');
    const relPath = path.posix.join('tool-results', args.runId, args.stepId, args.name);
    const target = path.join(this.root, ...relPath.split('/'));
    await writeFileAtomic(target, args.content);
    const readPath = this.readablePathOf(target);
    return {
      relPath,
      ...(readPath === undefined ? {} : { readPath }),
      bytes: Buffer.byteLength(args.content, 'utf8'),
      sha256: createHash('sha256').update(args.content, 'utf8').digest('hex'),
    };
  }

  /** The absolute path to offer the model, or `undefined` when `readFile` would refuse it. */
  private readablePathOf(target: string): string | undefined {
    for (const root of this.readableRoots) {
      // Executors resolve the target through realpath and check the root's realpath,
      // while the loop's guard checks the declared root lexically: satisfy both.
      if (!isInsideAllowedRoots(target, [root.declared])) continue;
      let real: string;
      try {
        real = realpathSync.native(target);
      } catch {
        continue;
      }
      if (isInsideAllowedRoots(real, [root.canonical])) return target;
    }
    return undefined;
  }
}
