// Read-only database overview: connection, tables with row counts, applied migrations.
import { inspectDatabase } from '../inspect.js';
import { printHeading, runDatabaseCli } from './run.js';

await runDatabaseCli('db:inspect', async (prisma) => {
  const { connection, tables, migrations } = await inspectDatabase(prisma);
  printHeading('Connection');
  console.log(
    `database "${connection.database}", schema "${connection.schema}", PostgreSQL ${connection.serverVersion}, round trip ${connection.latencyMs} ms`,
  );
  printHeading(`Tables in schema "${connection.schema}" (${tables.length})`);
  if (tables.length === 0) console.log('(none: the schema is empty)');
  for (const t of tables) console.log(`${t.name.padEnd(28)} ${t.rows} rows`);
  printHeading('Applied migrations');
  if (migrations === null) console.log('(none: _prisma_migrations does not exist yet)');
  else
    for (const m of migrations)
      console.log(
        `${m.name}  ${m.finishedAt ? 'applied' : 'NOT FINISHED'}${m.rolledBackAt ? ' (rolled back)' : ''}`,
      );
  return true;
});
