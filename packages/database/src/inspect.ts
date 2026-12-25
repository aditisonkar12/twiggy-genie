import {
  checkDatabaseConnection,
  type DatabaseConnectionInfo,
  getClientSchema,
  qualifiedTable,
} from './client.js';
import type { PrismaClient } from './generated/prisma/client.js';

export interface DatabaseInspection {
  connection: DatabaseConnectionInfo;
  /** Base tables in the client's schema with exact row counts. Read-only. */
  tables: { name: string; rows: number }[];
  /** Applied Prisma migrations, or null when the migrations table does not exist yet. */
  migrations: { name: string; finishedAt: Date | null; rolledBackAt: Date | null }[] | null;
}

/** Read-only overview of the database. Never modifies anything. */
export async function inspectDatabase(prisma: PrismaClient): Promise<DatabaseInspection> {
  const connection = await checkDatabaseConnection(prisma);
  const schema = getClientSchema(prisma);
  const tableNames = await prisma.$queryRaw<{ name: string }[]>`
    SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = ${schema} AND table_type = 'BASE TABLE'
    ORDER BY table_name`;

  const tables: DatabaseInspection['tables'] = [];
  for (const { name } of tableNames) {
    const [row] = await prisma.$queryRaw<{ count: bigint }[]>`
      SELECT count(*) AS count FROM ${qualifiedTable(prisma, name)}`;
    tables.push({ name, rows: Number(row?.count ?? 0) });
  }

  let migrations: DatabaseInspection['migrations'] = null;
  if (tableNames.some((t) => t.name === '_prisma_migrations')) {
    const rows = await prisma.$queryRaw<
      { migration_name: string; finished_at: Date | null; rolled_back_at: Date | null }[]
    >`SELECT migration_name, finished_at, rolled_back_at
      FROM ${qualifiedTable(prisma, '_prisma_migrations')} ORDER BY started_at`;
    migrations = rows.map((r) => ({
      name: r.migration_name,
      finishedAt: r.finished_at,
      rolledBackAt: r.rolled_back_at,
    }));
  }
  return { connection, tables, migrations };
}
