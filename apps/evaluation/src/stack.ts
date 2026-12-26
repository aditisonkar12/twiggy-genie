import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { buildApp as buildAgentApp, DEFAULT_AGENT_CONFIG, type LlmProvider } from '@twiggy/agent';
import { buildApp as buildApiApp } from '@twiggy/api';
import { type CommerceConfig, createCommerceConfig } from '@twiggy/commerce';
import { resolveMigrationDatabaseUrl } from '@twiggy/config';
import {
  createPrismaClient,
  dropTestSchemas,
  migrateTestSchema,
  newTestSchemaName,
  type PrismaClient,
  seedCatalog,
  sweepStaleTestSchemas,
  withSchema,
} from '@twiggy/database';
import type { FastifyInstance } from 'fastify';
import { instrumentedConnectMcp, instrumentProvider, Recorder } from './instrument.js';

/*
 * The system under evaluation, assembled from the REAL applications:
 *   - a throwaway, migrated and seeded `twiggy_test_*_eval` schema (never the
 *     application schema; dropped at the end, also after failures);
 *   - the REST API (apps/api) with the MCP server mounted at /mcp, exactly as
 *     in production: POST /api/eval/token provisions users, the approval route
 *     records high-value approvals;
 *   - the Genie agent (apps/agent) talking to that /mcp endpoint over HTTP.
 * All three share one simulated clock, so opening hours, confirmation expiry
 * and the order lifecycle do not depend on when the evaluation is run.
 */

/** Evaluations run at 13:00 IST on 2026-12-26 (lunch time: normal-hours restaurants are open). */
export const EVAL_CLOCK_START = new Date('2026-12-26T13:00:00+05:30');

/** Simulated time: starts at EVAL_CLOCK_START, follows the real clock, and can jump forward. */
export class SimClock {
  private readonly realStart = Date.now();
  private offsetMs = 0;
  constructor(readonly start: Date = EVAL_CLOCK_START) {}
  now = (): Date => new Date(this.start.getTime() + (Date.now() - this.realStart) + this.offsetMs);
  advanceSeconds(seconds: number): void {
    this.offsetMs += seconds * 1000;
  }
}

export interface StackSettings {
  confirmationTtlSeconds: number;
  orderStatusStepSeconds: number;
  enforceOpeningHours: boolean;
  deliveryFeePaise: number;
  agent: typeof DEFAULT_AGENT_CONFIG;
}

export const STACK_SETTINGS: StackSettings = {
  confirmationTtlSeconds: 300,
  orderStatusStepSeconds: 60,
  enforceOpeningHours: true,
  deliveryFeePaise: 0,
  agent: DEFAULT_AGENT_CONFIG,
};

export interface EvalStack {
  schema: string;
  apiUrl: string;
  agentUrl: string;
  prisma: PrismaClient;
  clock: SimClock;
  recorder: Recorder;
  commerce: CommerceConfig;
  /** Server log lines at error level or above (any of them is an infrastructure signal). */
  errorLogs: () => string[];
  close: () => Promise<{ schemaDropped: boolean }>;
}

function captureErrors(lines: string[]): Writable {
  return new Writable({
    write(chunk, _encoding, done) {
      for (const line of String(chunk).split('\n')) {
        if (/"level":(50|60)/.test(line)) lines.push(line.slice(0, 500));
      }
      done();
    },
  });
}

async function listen(app: FastifyInstance): Promise<string> {
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return `http://127.0.0.1:${address.port}`;
}

export async function startEvalStack(options: {
  baseDatabaseUrl: string;
  provider: LlmProvider;
  log?: (message: string) => void;
}): Promise<EvalStack> {
  const log = options.log ?? (() => {});
  const base = options.baseDatabaseUrl;
  await sweepStaleTestSchemas(base);
  const schema = newTestSchemaName('eval');
  log(`creating isolated schema ${schema}`);
  let prisma: PrismaClient | null = null;
  const apps: FastifyInstance[] = [];
  try {
    await migrateTestSchema(schema, resolveMigrationDatabaseUrl(process.env) ?? base);
    prisma = createPrismaClient({ databaseUrl: withSchema(base, schema), maxConnections: 8 });
    const seeded = await seedCatalog(prisma);
    log(`seeded catalog into the test schema (${JSON.stringify(seeded).slice(0, 120)})`);

    // A fresh random signing secret per run: tokens issued here are useless anywhere else.
    const authSecret = randomBytes(32).toString('hex');
    const clock = new SimClock();
    const recorder = new Recorder();
    const errors: string[] = [];
    const commerce = createCommerceConfig({
      authSecret,
      confirmationTtlSeconds: STACK_SETTINGS.confirmationTtlSeconds,
      orderStatusStepSeconds: STACK_SETTINGS.orderStatusStepSeconds,
      enforceOpeningHours: STACK_SETTINGS.enforceOpeningHours,
      deliveryFeePaise: STACK_SETTINGS.deliveryFeePaise,
      lifecycleSimulation: 'on_read',
    });

    const api = buildApiApp({
      prisma,
      commerce,
      authSecret,
      sessionTtlSeconds: 3600,
      evalTokenTtlSeconds: 86_400,
      corsOrigins: [],
      rateLimits: { globalPerMinute: 100_000, authPerMinute: 10_000, evalTokenPerMinute: 10_000 },
      now: clock.now,
      logger: { level: 'error', stream: captureErrors(errors) },
    });
    apps.push(api);
    const apiUrl = await listen(api);

    const agent = buildAgentApp({
      prisma,
      authSecret,
      provider: instrumentProvider(options.provider, recorder),
      mcpUrl: `${apiUrl}/mcp`,
      agent: STACK_SETTINGS.agent,
      corsOrigins: [],
      rateLimitPerMinute: 100_000,
      now: clock.now,
      logger: { level: 'error', stream: captureErrors(errors) },
      connectMcp: instrumentedConnectMcp({ url: `${apiUrl}/mcp`, timeoutMs: 30_000 }, recorder),
    });
    apps.push(agent);
    const agentUrl = await listen(agent);

    const client = prisma;
    return {
      schema,
      apiUrl,
      agentUrl,
      prisma: client,
      clock,
      recorder,
      commerce,
      errorLogs: () => [...errors],
      close: async () => {
        for (const app of apps.reverse()) await app.close().catch(() => undefined);
        await client.$disconnect().catch(() => undefined);
        await dropTestSchemas(base, [schema]);
        return { schemaDropped: !(await schemaExists(base, schema)) };
      },
    };
  } catch (error) {
    for (const app of apps.reverse()) await app.close().catch(() => undefined);
    await prisma?.$disconnect().catch(() => undefined);
    await dropTestSchemas(base, [schema]).catch(() => undefined);
    throw error;
  }
}

export async function schemaExists(baseUrl: string, schema: string): Promise<boolean> {
  const client = createPrismaClient({ databaseUrl: baseUrl, maxConnections: 1 });
  try {
    const rows = await client.$queryRaw<{ n: bigint }[]>`
      SELECT count(*)::bigint AS n FROM information_schema.schemata WHERE schema_name = ${schema}`;
    return Number(rows[0]?.n ?? 0) > 0;
  } finally {
    await client.$disconnect();
  }
}
