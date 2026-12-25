import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRootEnvFile, redactDatabaseUrl, resolveMigrationDatabaseUrl } from '@twiggy/config';
import { createPrismaClient, seedCatalog } from '@twiggy/database';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Migrated + seeded throwaway schema for commerce tests; null when DB tests are skipped. */
    commerceDatabaseUrl: string | null;
  }
}

const databasePackageDir = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'database',
);

/**
 * Commerce tests never touch the application schema. Each run creates a uniquely
 * named schema (twiggy_test_<time>_<random>_commerce), applies the real
 * migrations, seeds the real catalog from data/source, and drops it afterwards.
 */
export default async function setup(project: TestProject) {
  loadRootEnvFile();
  const baseUrl = process.env.DATABASE_URL?.trim();
  if (!baseUrl) {
    if (process.env.REQUIRE_DB_TESTS === '1')
      throw new Error('REQUIRE_DB_TESTS=1 but DATABASE_URL is not set');
    console.warn(
      '\n[commerce tests] DATABASE_URL is not set: database-backed tests are SKIPPED.\n',
    );
    project.provide('commerceDatabaseUrl', null);
    return;
  }

  const schema = `twiggy_test_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}_commerce`;
  const withSchema = (url: string) => {
    const parsed = new URL(url);
    parsed.searchParams.set('schema', schema);
    return parsed.toString();
  };

  const migration = spawnSync(
    join(databasePackageDir, 'node_modules', '.bin', 'prisma'),
    ['migrate', 'deploy'],
    {
      cwd: databasePackageDir,
      env: {
        ...process.env,
        DIRECT_DATABASE_URL: withSchema(resolveMigrationDatabaseUrl(process.env) ?? baseUrl),
      },
      encoding: 'utf8',
    },
  );
  if (migration.status !== 0) {
    const output = `${migration.stdout ?? ''}${migration.stderr ?? ''}`.replace(
      /postgres(ql)?:\/\/\S+/g,
      (u) => redactDatabaseUrl(u),
    );
    throw new Error(`prisma migrate deploy into ${schema} failed:\n${output}`);
  }

  const testUrl = withSchema(baseUrl);
  const seeder = createPrismaClient({ databaseUrl: testUrl, maxConnections: 2 });
  try {
    await seedCatalog(seeder);
  } finally {
    await seeder.$disconnect();
  }
  project.provide('commerceDatabaseUrl', testUrl);

  return async () => {
    const admin = createPrismaClient({ databaseUrl: baseUrl, maxConnections: 1 });
    try {
      if (!/^twiggy_test_[a-z0-9_]+$/.test(schema)) throw new Error(`Refusing to drop ${schema}`);
      await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await admin.$disconnect();
    }
  };
}
