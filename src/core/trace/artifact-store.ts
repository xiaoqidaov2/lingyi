import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ToolArtifactRef } from '../../contracts/model.js';
import type { ArtifactStore } from '../loop/ports.js';
import { assertSafeSegment, writeFileAtomic } from './fs-utils.js';

/**
 * Full tool output store (Issue #46). Layout:
 *
 *   <dataRoot>/tool-results/<runId>/<stepId>/<name>
 *
 * The model only sees a bounded, tail-preserving excerpt; the trace and a human
 * reviewer can open the artifact by its data-root-relative path. Names are
 * constrained to single safe path segments so a tool never chooses the path.
 */
export class FileArtifactStore implements ArtifactStore {
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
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
    return {
      relPath,
      bytes: Buffer.byteLength(args.content, 'utf8'),
      sha256: createHash('sha256').update(args.content, 'utf8').digest('hex'),
    };
  }
}
