import { loadRootEnvFile, resolveMigrationDatabaseUrl } from '@twiggy/config';
import {
  createPrismaClient,
  dropTestSchemas,
  migrateTestSchema,
  newTestSchemaName,
  seedCatalog,
  sweepStaleTestSchemas,
  withSchema,
} from '@twiggy/database';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Migrated + seeded throwaway schema for commerce tests; null when DB tests are skipped. */
    commerceDatabaseUrl: string | null;
  }
}

/**
 * Commerce tests never touch the application schema. Each run migrates and
 * seeds a uniquely named throwaway schema and drops it afterwards (also when
 * setup fails part-way). Stale schemas from interrupted runs are swept.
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

  await sweepStaleTestSchemas(baseUrl);
  const schema = newTestSchemaName('commerce');
  const testUrl = withSchema(baseUrl, schema);
  try {
    await migrateTestSchema(schema, resolveMigrationDatabaseUrl(process.env) ?? baseUrl);
    const seeder = createPrismaClient({ databaseUrl: testUrl, maxConnections: 2 });
    try {
      await seedCatalog(seeder);
    } finally {
      await seeder.$disconnect();
    }
  } catch (error) {
    await dropTestSchemas(baseUrl, [schema]);
    throw error;
  }
  project.provide('commerceDatabaseUrl', testUrl);
  return () => dropTestSchemas(baseUrl, [schema]);
}
