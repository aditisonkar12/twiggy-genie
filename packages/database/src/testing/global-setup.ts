import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRootEnvFile, redactDatabaseUrl, resolveMigrationDatabaseUrl } from '@twiggy/config';
import type { TestProject } from 'vitest/node';
import { createPrismaClient } from '../client.js';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Migrated, isolated schema shared by schema/isolation tests; null when DB tests are skipped. */
    testDatabaseUrl: string | null;
    /** Migrated, never-seeded schema used only by the seed tests. */
    seedTestDatabaseUrl: string | null;
  }
}

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TEST_SCHEMA_PREFIX = 'twiggy_test_';

/**
 * Database integration tests never touch the application's schema. Each run
 * creates uniquely named schemas (twiggy_test_<time>_<random>), applies the real
 * migrations to them with `prisma migrate deploy`, and drops them afterwards.
 */
export default async function setup(project: TestProject) {
  loadRootEnvFile();
  const baseUrl = process.env.DATABASE_URL?.trim();
  if (!baseUrl) {
    if (process.env.REQUIRE_DB_TESTS === '1') {
      throw new Error('REQUIRE_DB_TESTS=1 but DATABASE_URL is not set');
    }
    console.warn(
      '\n[database tests] DATABASE_URL is not set: database integration tests are SKIPPED.\n',
    );
    project.provide('testDatabaseUrl', null);
    project.provide('seedTestDatabaseUrl', null);
    return;
  }

  const runId = `${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
  const schemas = [`${TEST_SCHEMA_PREFIX}${runId}_a`, `${TEST_SCHEMA_PREFIX}${runId}_seed`];
  const migrationBase = resolveMigrationDatabaseUrl(process.env) ?? baseUrl;

  for (const schema of schemas) migrate(withSchema(migrationBase, schema), schema);
  project.provide('testDatabaseUrl', withSchema(baseUrl, schemas[0] as string));
  project.provide('seedTestDatabaseUrl', withSchema(baseUrl, schemas[1] as string));

  return async () => {
    const admin = createPrismaClient({ databaseUrl: baseUrl, maxConnections: 1 });
    try {
      for (const schema of schemas) {
        if (!/^twiggy_test_[a-z0-9_]+$/.test(schema)) throw new Error(`Refusing to drop ${schema}`);
        await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      }
    } finally {
      await admin.$disconnect();
    }
  };
}

function withSchema(url: string, schema: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set('schema', schema);
  return parsed.toString();
}

function migrate(migrationUrl: string, schema: string): void {
  const result = spawnSync(
    join(packageDir, 'node_modules', '.bin', 'prisma'),
    ['migrate', 'deploy'],
    {
      cwd: packageDir,
      env: { ...process.env, DIRECT_DATABASE_URL: migrationUrl },
      encoding: 'utf8',
    },
  );
  if (result.status !== 0) {
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.replace(
      /postgres(ql)?:\/\/\S+/g,
      (u) => redactDatabaseUrl(u),
    );
    throw new Error(`prisma migrate deploy into test schema ${schema} failed:\n${output}`);
  }
}
