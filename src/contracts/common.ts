import { z } from 'zod';

/** Lowercase hex sha256 of the referenced content. */
export const contentHashSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'expected a lowercase hex sha256');

const unitInterval = z.number().min(0).max(1);

/** Normalized point, 0-1 relative to the client area's top-left corner. */
export const relPointSchema = z.strictObject({
  x: unitInterval,
  y: unitInterval,
});

/** Normalized region, 0-1 relative to the screenshot space. */
export const regionSchema = z.strictObject({
  x: unitInterval,
  y: unitInterval,
  width: unitInterval,
  height: unitInterval,
});

const assetRelativePath = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !value.startsWith('/') && !value.startsWith('\\') && !value.split(/[\\/]/).includes('..'),
    'expected a relative path inside the asset store',
  );

/** Reference to a content-addressed frame in the local asset store. */
export const frameRefSchema = z.strictObject({
  sha256: contentHashSchema,
  relPath: assetRelativePath,
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  space: z.literal('screenshot'),
  kind: z.enum(['full', 'crop']),
  region: regionSchema.optional(),
  capturedAt: z.iso.datetime(),
});

/** Pointer to the evidence behind a candidate or a diagnostic claim. */
export const evidenceRefSchema = z
  .strictObject({
    traceId: z.string().min(1).optional(),
    stepId: z.string().min(1).optional(),
    seq: z.number().int().nonnegative().optional(),
    frameSha256: contentHashSchema.optional(),
    feedbackId: z.string().min(1).optional(),
  })
  .refine(
    (ref) =>
      ref.traceId !== undefined ||
      ref.stepId !== undefined ||
      ref.seq !== undefined ||
      ref.frameSha256 !== undefined ||
      ref.feedbackId !== undefined,
    { message: 'an evidence ref needs at least one locator' },
  );

export const sideEffectLevelSchema = z.enum([
  'readOnly',
  'reversible',
  'irreversible',
  'dangerous',
]);

export const terminalStateSchema = z.enum(['Done', 'Failed', 'Aborted', 'BudgetExhausted']);

export const runModeSchema = z.enum(['explore', 'record', 'rerun', 'replay', 'work']);

export const jsonPatchOpSchema = z.strictObject({
  op: z.enum(['add', 'remove', 'replace']),
  path: z.string().min(1),
  value: z.unknown().optional(),
});

export type ContentHash = z.infer<typeof contentHashSchema>;
export type RelPoint = z.infer<typeof relPointSchema>;
export type Region = z.infer<typeof regionSchema>;
export type FrameRef = z.infer<typeof frameRefSchema>;
export type EvidenceRef = z.infer<typeof evidenceRefSchema>;
export type SideEffectLevel = z.infer<typeof sideEffectLevelSchema>;
export type TerminalState = z.infer<typeof terminalStateSchema>;
export type RunMode = z.infer<typeof runModeSchema>;
export type JsonPatchOp = z.infer<typeof jsonPatchOpSchema>;
