import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Confirmation IDs: "tgc_" + 32 random bytes (base64url, 43 chars) = 256 bits.
 * Only HMAC-SHA-256(authSecret, id) is stored; the plaintext is returned to the
 * user once by preview and never persisted or logged.
 */
export const CONFIRMATION_ID_PATTERN = /^tgc_[A-Za-z0-9_-]{43}$/;

export function generateConfirmationId(): string {
  return `tgc_${randomBytes(32).toString('base64url')}`;
}

export function hashConfirmationId(authSecret: string, confirmationId: string): string {
  return createHmac('sha256', authSecret).update(confirmationId).digest('hex');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** JSON with recursively sorted object keys, so equal data always hashes equally. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : v,
  );
}

/**
 * Snapshot hash stored in order_confirmations.snapshot_hash:
 *   "v1:<overall>:<cart>:<prices>:<delivery>:<restrictions>"
 * Each part is SHA-256 of the canonical JSON of that component. Keeping the
 * component hashes lets placement report WHICH part changed without storing
 * the raw snapshot. The column is never returned to callers.
 */
export const SNAPSHOT_COMPONENTS = ['cart', 'prices', 'delivery', 'restrictions'] as const;
export type SnapshotComponent = (typeof SNAPSHOT_COMPONENTS)[number];
export type SnapshotParts = Record<SnapshotComponent, unknown>;

export function encodeSnapshot(parts: SnapshotParts): string {
  const hashes = SNAPSHOT_COMPONENTS.map((c) => sha256Hex(canonicalJson(parts[c])));
  const overall = sha256Hex(hashes.join(':'));
  return ['v1', overall, ...hashes].join(':');
}

/** Components whose hash differs between a stored snapshot and the current one (all, if unparseable). */
export function changedSnapshotComponents(stored: string, current: string): SnapshotComponent[] {
  const a = stored.split(':');
  const b = current.split(':');
  if (a.length !== 6 || a[0] !== 'v1') return [...SNAPSHOT_COMPONENTS];
  return SNAPSHOT_COMPONENTS.filter((_, i) => !safeEqualHex(a[i + 2] ?? '', b[i + 2] ?? ''));
}

export function safeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}
