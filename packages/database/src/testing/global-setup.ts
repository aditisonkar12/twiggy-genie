import { loadRootEnvFile, resolveMigrationDatabaseUrl } from '@twiggy/config';
import type { TestProject } from 'vitest/node';
import {
  dropTestSchemas,
  migrateTestSchema,
  newTestSchemaName,
  sweepStaleTestSchemas,
  withSchema,
} from '../test-support.js';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Migrated, isolated schema shared by schema/isolation tests; null when DB tests are skipped. */
    testDatabaseUrl: string | null;
    /** Migrated, never-seeded schema used only by the seed tests. */
    seedTestDatabaseUrl: string | null;
  }
}

/**
 * Database integration tests never touch the application's schema. Each run
 * migrates two uniquely named throwaway schemas and drops them afterwards
 * (also when setup fails part-way). Stale schemas from interrupted runs are swept.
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

  await sweepStaleTestSchemas(baseUrl);
  const schemas = [newTestSchemaName('a'), newTestSchemaName('seed')];
  const migrationBase = resolveMigrationDatabaseUrl(process.env) ?? baseUrl;
  try {
    for (const schema of schemas) await migrateTestSchema(schema, migrationBase);
  } catch (error) {
    await dropTestSchemas(baseUrl, schemas);
    throw error;
  }
  project.provide('testDatabaseUrl', withSchema(baseUrl, schemas[0] as string));
  project.provide('seedTestDatabaseUrl', withSchema(baseUrl, schemas[1] as string));

  return () => dropTestSchemas(baseUrl, schemas);
}
