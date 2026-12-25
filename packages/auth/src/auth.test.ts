import { describe, expect, it } from 'vitest';
import {
  BEARER_TOKEN_PATTERN,
  generateBearerToken,
  hashBearerToken,
  hashPassword,
  parseAuthorizationHeader,
  verifyBearerToken,
  verifyPassword,
} from './index.js';

const SECRET = 'unit-test-secret-not-real-0123456789abcdef';

describe('bearer tokens', () => {
  it('are 256-bit, unique and match the documented format', () => {
    const tokens = new Set(Array.from({ length: 200 }, generateBearerToken));
    expect(tokens.size).toBe(200);
    for (const t of tokens) expect(t).toMatch(BEARER_TOKEN_PATTERN);
  });

  it('are stored as a keyed HMAC that depends on the secret', () => {
    const token = generateBearerToken();
    const h = hashBearerToken(SECRET, token);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).toBe(hashBearerToken(SECRET, token));
    expect(hashBearerToken(`${SECRET}x`, token)).not.toBe(h);
  });

  it('parses only well-formed Bearer headers', () => {
    const token = generateBearerToken();
    expect(parseAuthorizationHeader(`Bearer ${token}`)).toBe(token);
    expect(parseAuthorizationHeader(`  Bearer ${token}  `)).toBe(token);
    for (const bad of [
      undefined,
      null,
      '',
      'Bearer',
      `bearer ${token}`,
      `Basic ${token}`,
      `Bearer ${token} extra`,
      'Bearer tgt_short',
      ['Bearer x'],
    ]) {
      expect(parseAuthorizationHeader(bad)).toBeNull();
    }
  });

  it('rejects malformed tokens without touching the database', async () => {
    const prisma = new Proxy(
      {},
      {
        get: () => {
          throw new Error('database must not be used');
        },
      },
    );
    const deps = { prisma: prisma as never, authSecret: SECRET, now: () => new Date() };
    expect(await verifyBearerToken(deps, null)).toBeNull();
    expect(await verifyBearerToken(deps, 'not-a-token')).toBeNull();
  });
});

describe('passwords', () => {
  it('hash with Argon2id and verify only the right password', async () => {
    const h = await hashPassword('a long passphrase');
    expect(h).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword(h, 'a long passphrase')).toBe(true);
    expect(await verifyPassword(h, 'wrong passphrase')).toBe(false);
    expect(await verifyPassword('not-a-hash', 'x')).toBe(false);
  });
});
