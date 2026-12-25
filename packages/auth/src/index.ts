import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import type { AccessTokenPurpose, Prisma, PrismaClient } from '@twiggy/database';

/*
 * The ONE authentication implementation, shared by the REST API (apps/api)
 * and the MCP server (apps/mcp-server). Moved unchanged from apps/api in
 * Phase 6 so both transports verify tokens identically.
 *
 * Passwords: Argon2id, m = 19 MiB, t = 2, p = 1 (OWASP baseline), PHC string.
 * Bearer tokens: "tgt_" + 32 random bytes (256 bits, base64url). Only
 * HMAC-SHA-256(AUTH_SECRET, token) is stored (access_tokens.token_hash, unique).
 * Sessions (purpose "session") and evaluation tokens (purpose "evaluation")
 * share the same table and the same verification.
 */

const ARGON2ID = 2; // Algorithm.Argon2id (a const enum in @node-rs/argon2)
const PASSWORD_OPTIONS = {
  algorithm: ARGON2ID,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

export const BEARER_TOKEN_PATTERN = /^tgt_[A-Za-z0-9_-]{43}$/;

export function hashPassword(password: string): Promise<string> {
  return hash(password, PASSWORD_OPTIONS);
}

export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  try {
    return await verify(passwordHash, password);
  } catch {
    return false;
  }
}

let dummyHash: Promise<string> | undefined;
/** Spends the same work as a real verification so unknown emails are not faster to reject. */
export async function verifyAgainstDummy(password: string): Promise<void> {
  dummyHash ??= hashPassword(randomBytes(16).toString('hex'));
  await verifyPassword(await dummyHash, password);
}

export function generateBearerToken(): string {
  return `tgt_${randomBytes(32).toString('base64url')}`;
}

export function hashBearerToken(authSecret: string, token: string): string {
  return createHmac('sha256', authSecret).update(token).digest('hex');
}

type Db = PrismaClient | Prisma.TransactionClient;

/** Creates a token row and returns the plaintext (the only time it exists). */
export async function issueToken(
  db: Db,
  input: {
    userId: string;
    purpose: AccessTokenPurpose;
    authSecret: string;
    ttlSeconds: number;
    now: Date;
  },
): Promise<{ token: string; expiresAt: Date }> {
  const token = generateBearerToken();
  const expiresAt = new Date(input.now.getTime() + input.ttlSeconds * 1000);
  await db.accessToken.create({
    data: {
      userId: input.userId,
      purpose: input.purpose,
      tokenHash: hashBearerToken(input.authSecret, token),
      createdAt: input.now,
      expiresAt,
    },
  });
  return { token, expiresAt };
}

export interface AuthContext {
  userId: string;
  tokenId: string;
  purpose: AccessTokenPurpose;
}

/**
 * Extracts the token from an Authorization header value ("Bearer tgt_…").
 * Returns null for anything missing or malformed.
 */
export function parseAuthorizationHeader(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec(header.trim());
  const token = match?.[1];
  return token && BEARER_TOKEN_PATTERN.test(token) ? token : null;
}

export interface VerifyDeps {
  prisma: PrismaClient;
  authSecret: string;
  now: () => Date;
}

/**
 * Verifies a bearer token: format -> HMAC -> unique lookup -> timing-safe
 * comparison -> not revoked -> not expired. Returns null on ANY failure so
 * callers can answer with one generic 401 that does not say which check failed.
 */
export async function verifyBearerToken(
  deps: VerifyDeps,
  token: string | null,
): Promise<AuthContext | null> {
  if (!token || !BEARER_TOKEN_PATTERN.test(token)) return null;
  const tokenHash = hashBearerToken(deps.authSecret, token);
  const row = await deps.prisma.accessToken.findUnique({
    where: { tokenHash },
    select: {
      id: true,
      userId: true,
      purpose: true,
      tokenHash: true,
      expiresAt: true,
      revokedAt: true,
    },
  });
  if (!row) return null;
  const a = Buffer.from(row.tokenHash, 'utf8');
  const b = Buffer.from(tokenHash, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  if (row.revokedAt !== null || row.expiresAt.getTime() <= deps.now().getTime()) return null;
  return { userId: row.userId, tokenId: row.id, purpose: row.purpose };
}
