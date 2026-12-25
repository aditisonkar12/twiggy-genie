import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactDatabaseUrl } from '@twiggy/config';
import { createPrismaClient } from './client.js';

/*
 * Throwaway-schema support for database-backed test suites (database,
 * commerce, api). Each suite migrates its OWN uniquely named schema
 * (twiggy_test_<base36 time>_<random>_<suffix>) and drops it afterwards.
 * Application schemas are never touched: every drop is restricted to names
 * matching TEST_SCHEMA_PATTERN.
 */

export const TEST_SCHEMA_PREFIX = 'twiggy_test_';
const TEST_SCHEMA_PATTERN = /^twiggy_test_([a-z0-9]+)_[a-z0-9_]+$/;

/** packages/database, both from src/ (tests) and dist/ (built). */
const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..');

export function newTestSchemaName(suffix: string): string {
  if (!/^[a-z0-9]+$/.test(suffix)) throw new Error('invalid test schema suffix');
  return `${TEST_SCHEMA_PREFIX}${Date.now().toString(36)}_${randomBytes(3).toString('hex')}_${suffix}`;
}

export function withSchema(url: string, schema: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set('schema', schema);
  return parsed.toString();
}

function assertTestSchema(schema: string): void {
  if (!TEST_SCHEMA_PATTERN.test(schema))
    throw new Error(`Refusing to touch non-test schema ${schema}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Applies the real migrations to a test schema with `prisma migrate deploy`.
 * Prisma serialises migrations with a database-wide advisory lock (10 s wait),
 * so suites migrating in parallel can time out (P1002). Such failures are
 * retried with backoff; any other failure is thrown with credentials redacted.
 */
export async function migrateTestSchema(
  schema: string,
  migrationBaseUrl: string,
  options: { attempts?: number } = {},
): Promise<void> {
  assertTestSchema(schema);
  const attempts = options.attempts ?? 8;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const result = spawnSync(
      join(packageDir, 'node_modules', '.bin', 'prisma'),
      ['migrate', 'deploy'],
      {
        cwd: packageDir,
        env: {
          ...process.env,
          DIRECT_DATABASE_URL: withSchema(migrationBaseUrl, schema),
          // Each suite owns its schema, so the global lock is not needed (best effort; retries still apply).
          PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK: '1',
        },
        encoding: 'utf8',
      },
    );
    if (result.status === 0) return;
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    const lockTimeout = /advisory lock|P1002/i.test(output);
    if (!lockTimeout || attempt === attempts) {
      const safe = output.replace(/postgres(ql)?:\/\/\S+/g, (u) => redactDatabaseUrl(u));
      throw new Error(`prisma migrate deploy into ${schema} failed (attempt ${attempt}):\n${safe}`);
    }
    await sleep(1000 * attempt + Math.floor(Math.random() * 1000));
  }
}

/** Drops the given test schemas (only names matching the test pattern). */
export async function dropTestSchemas(baseUrl: string, schemas: string[]): Promise<void> {
  if (schemas.length === 0) return;
  const admin = createPrismaClient({ databaseUrl: baseUrl, maxConnections: 1 });
  try {
    for (const schema of schemas) {
      assertTestSchema(schema);
      await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  } finally {
    await admin.$disconnect();
  }
}

/**
 * Drops test schemas left behind by interrupted runs (older than maxAgeMs,
 * judged by the creation time encoded in the name). Young schemas belong to
 * runs that may still be in progress and are left alone.
 */
export async function sweepStaleTestSchemas(
  baseUrl: string,
  maxAgeMs = 2 * 60 * 60 * 1000,
): Promise<string[]> {
  const admin = createPrismaClient({ databaseUrl: baseUrl, maxConnections: 1 });
  let stale: string[] = [];
  try {
    const rows = await admin.$queryRaw<{ name: string }[]>`
      SELECT nspname AS name FROM pg_namespace WHERE nspname LIKE 'twiggy\\_test\\_%'`;
    stale = rows
      .map((r) => r.name)
      .filter((name) => {
        const match = TEST_SCHEMA_PATTERN.exec(name);
        const created = match ? Number.parseInt(match[1] as string, 36) : Number.NaN;
        return Number.isFinite(created) && Date.now() - created > maxAgeMs;
      });
  } finally {
    await admin.$disconnect();
  }
  await dropTestSchemas(baseUrl, stale);
  return stale;
}
