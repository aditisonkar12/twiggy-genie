import { describe, expect, it } from 'vitest';
import {
  redactDatabaseUrl,
  resolveMigrationDatabaseUrl,
  splitDatabaseSchema,
  toNeonDirectUrl,
} from './index.js';

// Fake credentials only.
const POOLED =
  'postgresql://user:pw@ep-cool-name-123-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require';
const DIRECT =
  'postgresql://user:pw@ep-cool-name-123.ap-southeast-1.aws.neon.tech/neondb?sslmode=require';

describe('database URL helpers', () => {
  it('converts a Neon pooled URL to its direct endpoint', () => {
    expect(toNeonDirectUrl(POOLED)).toBe(DIRECT);
    expect(toNeonDirectUrl(DIRECT)).toBe(DIRECT);
  });

  it('leaves non-Neon URLs unchanged', () => {
    const local = 'postgresql://u:p@db-pooler.internal:5432/app';
    expect(toNeonDirectUrl(local)).toBe(local);
  });

  it('prefers an explicit DIRECT_DATABASE_URL for migrations', () => {
    const explicit = 'postgresql://u:p@elsewhere:5432/app';
    expect(
      resolveMigrationDatabaseUrl({ DATABASE_URL: POOLED, DIRECT_DATABASE_URL: explicit }),
    ).toBe(explicit);
    expect(resolveMigrationDatabaseUrl({ DATABASE_URL: POOLED, DIRECT_DATABASE_URL: '' })).toBe(
      DIRECT,
    );
    expect(resolveMigrationDatabaseUrl({})).toBeUndefined();
  });

  it('splits the ?schema= parameter from the connection string', () => {
    const { connectionString, schema } = splitDatabaseSchema(`${POOLED}&schema=twiggy_test_1`);
    expect(schema).toBe('twiggy_test_1');
    expect(connectionString).toBe(POOLED);
    expect(splitDatabaseSchema(POOLED).schema).toBe('public');
    expect(() => splitDatabaseSchema(`${POOLED}&schema=bad;drop`)).toThrow(/invalid \?schema=/);
  });

  it('redacts credentials and query parameters', () => {
    const redacted = redactDatabaseUrl(POOLED);
    expect(redacted).not.toContain('pw');
    expect(redacted).not.toContain('user');
    expect(redacted).toBe(
      'postgresql://***@ep-cool-name-123-pooler.ap-southeast-1.aws.neon.tech/neondb',
    );
  });
});
