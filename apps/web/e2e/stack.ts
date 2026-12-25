import { type ChildProcess, spawn } from 'node:child_process';
import { join } from 'node:path';
import { findWorkspaceRoot, loadRootEnvFile, resolveMigrationDatabaseUrl } from '@twiggy/config';
import {
  createPrismaClient,
  dropTestSchemas,
  migrateTestSchema,
  newTestSchemaName,
  seedCatalog,
  sweepStaleTestSchemas,
  withSchema,
} from '@twiggy/database';

/*
 * The local stack for the end-to-end suite:
 *   - a throwaway, migrated and seeded twiggy_test_web_* schema (dropped at the end;
 *     the public schema and the dataset are never touched);
 *   - the REAL API server (apps/api/dist/server.js) with MCP mounted at /mcp;
 *   - the REAL agent app with the scripted model (apps/agent/src/testing/e2e-agent.ts);
 *   - the production web build (next start).
 * Opening hours are not enforced (ENFORCE_OPENING_HOURS=false) so the suite does
 * not depend on the time of day; is_open=false restaurants are still refused.
 */

export const PORTS = { api: 4310, agent: 4311, web: 4312 };
export const WEB_URL = `http://127.0.0.1:${PORTS.web}`;
export const API_URL = `http://127.0.0.1:${PORTS.api}`;

export interface Stack {
  schema: string;
  logs: { name: string; lines: string[] }[];
  stop: () => Promise<void>;
}

async function waitFor(url: string, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`timed out waiting for ${url}`);
}

function start(
  name: string,
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  logs: Stack['logs'],
): ChildProcess {
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = { name, lines: [] as string[] };
  logs.push(log);
  const collect = (chunk: Buffer) =>
    log.lines.push(...chunk.toString().split('\n').filter(Boolean));
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  return child;
}

export async function startStack(): Promise<Stack> {
  const root = findWorkspaceRoot() ?? process.cwd();
  loadRootEnvFile();
  const base = process.env.DATABASE_URL?.trim();
  const authSecret = process.env.AUTH_SECRET?.trim();
  if (!base || !authSecret)
    throw new Error('DATABASE_URL and AUTH_SECRET must be set (root .env) for the e2e suite');

  await sweepStaleTestSchemas(base);
  const schema = newTestSchemaName('web');
  const url = withSchema(base, schema);
  const logs: Stack['logs'] = [];
  const children: ChildProcess[] = [];
  const stop = async () => {
    for (const c of children) c.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 1000));
    for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
    await dropTestSchemas(base, [schema]);
  };

  try {
    await migrateTestSchema(
      schema,
      resolveMigrationDatabaseUrl({
        DATABASE_URL: process.env.DATABASE_URL,
        DIRECT_DATABASE_URL: process.env.DIRECT_DATABASE_URL,
      }) ?? base,
    );
    const seeder = createPrismaClient({ databaseUrl: url, maxConnections: 2 });
    try {
      await seedCatalog(seeder);
    } finally {
      await seeder.$disconnect();
    }

    const common = {
      DATABASE_URL: url,
      AUTH_SECRET: authSecret,
      NODE_ENV: 'production',
      LOG_LEVEL: 'warn',
    };
    children.push(
      start(
        'api',
        process.execPath,
        [join(root, 'apps/api/dist/server.js')],
        root,
        {
          ...common,
          API_PORT: String(PORTS.api),
          HOST: '127.0.0.1',
          ENFORCE_OPENING_HOURS: 'false',
          // The lifecycle advances every 4 s in this run so it can be observed end to end.
          ORDER_LIFECYCLE_SIMULATION: 'on_read',
          ORDER_STATUS_STEP_SECONDS: '4',
          RATE_LIMIT_GLOBAL_PER_MINUTE: '100000',
          RATE_LIMIT_AUTH_PER_MINUTE: '1000',
          RATE_LIMIT_EVAL_TOKEN_PER_MINUTE: '1000',
          APP_URL: WEB_URL,
        },
        logs,
      ),
    );
    await waitFor(`${API_URL}/health`, 60_000);
    // Warm the API's database pool (a cold pool can exceed Prisma's 2 s transaction
    // wait against a remote database: see docs/AUDIT.md §14, known limitations).
    await fetch(`${API_URL}/api/eval/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', city: 'Bengaluru' }),
    }).catch(() => undefined);

    children.push(
      start(
        'agent',
        join(root, 'apps/agent/node_modules/.bin/tsx'),
        [join(root, 'apps/agent/src/testing/e2e-agent.ts')],
        join(root, 'apps/agent'),
        {
          ...common,
          AGENT_PORT: String(PORTS.agent),
          MCP_URL: `${API_URL}/mcp`,
          E2E_STEP_DELAY_MS: '250',
        },
        logs,
      ),
    );
    await waitFor(`http://127.0.0.1:${PORTS.agent}/health`, 60_000);

    children.push(
      start(
        'web',
        join(root, 'apps/web/node_modules/.bin/next'),
        ['start', '--port', String(PORTS.web), '--hostname', '127.0.0.1'],
        join(root, 'apps/web'),
        {
          API_URL,
          AGENT_URL: `http://127.0.0.1:${PORTS.agent}`,
          APP_URL: WEB_URL,
          NODE_ENV: 'production',
        },
        logs,
      ),
    );
    await waitFor(`${WEB_URL}/login`, 60_000);
    return { schema, logs, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
