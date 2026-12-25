import { loadRootEnvFile, resolveMigrationDatabaseUrl } from '@twiggy/config';
import { defineConfig } from 'prisma/config';

// Prisma 7 does not load .env files itself. Values already present in the
// process environment (hosting platform, CI, tests) take precedence.
loadRootEnvFile();

// The CLI (migrate, db execute) needs a direct connection. On Neon this is
// derived from the pooled DATABASE_URL unless DIRECT_DATABASE_URL is set.
// `prisma generate` and `prisma validate` need no URL, so it stays optional
// and offline commands work without credentials.
const url = resolveMigrationDatabaseUrl(process.env);

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx src/cli/seed.ts',
  },
  ...(url ? { datasource: { url } } : {}),
});
