import { createHash } from 'node:crypto';
import type { StateLedger } from '../../contracts/run.js';

/** Canonical JSON: object keys sorted, no whitespace. Used for every digest. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort((a, b) => a.localeCompare(b));
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Digest carried by `RunCheckpoint.ledgerHash` (TRD §4.6). */
export function ledgerDigest(ledger: StateLedger): string {
  return sha256(stableStringify(ledger));
}
