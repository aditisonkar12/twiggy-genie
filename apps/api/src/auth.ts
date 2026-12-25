import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import type { AccessTokenPurpose, Prisma, PrismaClient } from '@twiggy/database';
import type { FastifyRequest } from 'fastify';
import { ApiError } from './errors.js';

/*
 * Passwords: Argon2id, m = 19 MiB, t = 2, p = 1 (OWASP baseline), salted, in
 * the self-describing PHC string format. Plaintext passwords are never stored
 * or logged.
 *
 * Bearer tokens: "tgt_" + 32 random bytes (256 bits, base64url). Only
 * HMAC-SHA-256(AUTH_SECRET, token) is stored (access_tokens.token_hash, unique).
 * The plaintext is returned exactly once (signup, login, eval token). The same
 * table and check serve web sessions (purpose "session") and evaluation tokens
 * (purpose "evaluation"), so an evaluation token works for REST and, later, MCP.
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

declare module 'fastify' {
  interface FastifyRequest {
    /** Set only by the authenticate hook. The ONLY source of user identity. */
    auth: AuthContext | null;
  }
}

const unauthorized = () =>
  new ApiError(401, 'UNAUTHORIZED', 'A valid bearer token is required.', {}, [], {
    'www-authenticate': 'Bearer',
  });

/** Extracts the bearer token from the Authorization header, or null if absent/malformed. */
export function readBearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec(header.trim());
  const token = match?.[1];
  return token && BEARER_TOKEN_PATTERN.test(`${token}`) ? token : null;
}

/**
 * Resolves the authenticated user from the bearer token. Rejects missing,
 * malformed, unknown, expired and revoked tokens with the same 401, so the
 * response never says which check failed.
 */
export async function authenticateRequest(
  request: FastifyRequest,
  deps: { prisma: PrismaClient; authSecret: string; now: () => Date },
): Promise<AuthContext> {
  const token = readBearerToken(request);
  if (!token) throw unauthorized();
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
  if (!row) throw unauthorized();
  const a = Buffer.from(row.tokenHash, 'utf8');
  const b = Buffer.from(tokenHash, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw unauthorized();
  if (row.revokedAt !== null || row.expiresAt.getTime() <= deps.now().getTime())
    throw unauthorized();
  return { userId: row.userId, tokenId: row.id, purpose: row.purpose };
}
