import { EnvValidationError, loadRootEnvFile } from '@twiggy/config';
import { createPrismaClient, DatabaseConnectionError } from '../client.js';
import { DatasetValidationError } from '../dataset/dataset.js';
import type { PrismaClient } from '../generated/prisma/client.js';

/**
 * Shared wrapper for database CLI scripts: loads the root .env, creates a
 * client, always disconnects, and turns known failures into clear messages
 * and a non-zero exit code. Never prints the connection string.
 */
export async function runDatabaseCli(
  name: string,
  task: (prisma: PrismaClient) => Promise<boolean>,
): Promise<void> {
  loadRootEnvFile();
  let prisma: PrismaClient | undefined;
  let ok = false;
  try {
    prisma = createPrismaClient({ maxConnections: 2 });
    ok = await task(prisma);
  } catch (error) {
    if (
      error instanceof EnvValidationError ||
      error instanceof DatabaseConnectionError ||
      error instanceof DatasetValidationError
    ) {
      console.error(`\n${name} failed:\n${error.message}`);
    } else {
      console.error(`\n${name} failed with an unexpected error:`);
      console.error(error);
    }
  } finally {
    await prisma?.$disconnect();
  }
  process.exitCode = ok ? 0 : 1;
}

export function printHeading(text: string): void {
  console.log(`\n=== ${text} ===`);
}
