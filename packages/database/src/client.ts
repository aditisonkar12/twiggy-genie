import { PrismaPg } from '@prisma/adapter-pg';
import {
  DEFAULT_DATABASE_SCHEMA,
  databaseEnvSchema,
  parseEnv,
  redactDatabaseUrl,
  splitDatabaseSchema,
} from '@twiggy/config';
import { Prisma, PrismaClient } from './generated/prisma/client.js';

export interface CreatePrismaClientOptions {
  /** Defaults to the validated DATABASE_URL from the environment. May include `?schema=`. */
  databaseUrl?: string;
  /** Maximum pooled connections (default 10). */
  maxConnections?: number;
}

/** The PostgreSQL schema each client was created for (used to qualify raw SQL). */
const clientSchemas = new WeakMap<PrismaClient, string>();

/**
 * Creates a new Prisma client backed by the `pg` driver adapter.
 * Throws EnvValidationError (naming the variable, never its value) when
 * DATABASE_URL is missing or not a PostgreSQL URL.
 */
export function createPrismaClient(options: CreatePrismaClientOptions = {}): PrismaClient {
  const databaseUrl = options.databaseUrl ?? parseEnv('database', databaseEnvSchema).DATABASE_URL;
  const { connectionString, schema } = splitDatabaseSchema(databaseUrl);
  const adapter = new PrismaPg(
    { connectionString: pinStrictSslMode(connectionString), max: options.maxConnections ?? 10 },
    {
      schema,
      // An idle pooled connection can be dropped by the server (e.g. Neon
      // autosuspend). Log the cause without the connection string.
      onPoolError: (error) => {
        console.error(`[database] idle connection error: ${describeDatabaseError(error)}`);
      },
    },
  );
  const client = new PrismaClient({ adapter });
  clientSchemas.set(client, schema);
  return client;
}

/**
 * pg 8 already treats sslmode=prefer|require|verify-ca as verify-full
 * (certificate and hostname verified) and warns that pg 9 will weaken these
 * to libpq semantics. Pinning verify-full keeps today's strict behaviour.
 */
export function pinStrictSslMode(connectionString: string): string {
  const url = new URL(connectionString);
  const mode = url.searchParams.get('sslmode');
  if (mode === 'prefer' || mode === 'require' || mode === 'verify-ca') {
    url.searchParams.set('sslmode', 'verify-full');
  }
  return url.toString();
}

/** Schema a client was created for; `public` unless the URL had `?schema=`. */
export function getClientSchema(client: PrismaClient): string {
  return clientSchemas.get(client) ?? DEFAULT_DATABASE_SCHEMA;
}

/** Quoted, schema-qualified identifier for raw SQL, e.g. "public"."dishes". */
export function qualifiedTable(client: PrismaClient, table: string): Prisma.Sql {
  return Prisma.raw(`${quoteIdentifier(getClientSchema(client))}.${quoteIdentifier(table)}`);
}

export function quoteIdentifier(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Unsafe SQL identifier: ${name}`);
  return `"${name}"`;
}

// --- Process-wide singleton --------------------------------------------------

const globalStore = globalThis as typeof globalThis & { __twiggyPrisma?: PrismaClient };

/**
 * Shared client for application code. Cached on globalThis so that watch-mode
 * reloads (tsx watch, Next.js dev) reuse one connection pool instead of
 * opening a new pool on every reload.
 */
export function getPrismaClient(): PrismaClient {
  globalStore.__twiggyPrisma ??= createPrismaClient();
  return globalStore.__twiggyPrisma;
}

/** Closes the shared client's pool. Safe to call more than once. */
export async function disconnectPrismaClient(): Promise<void> {
  const client = globalStore.__twiggyPrisma;
  globalStore.__twiggyPrisma = undefined;
  if (client) await client.$disconnect();
}

// --- Connection checks -------------------------------------------------------

export class DatabaseConnectionError extends Error {
  override readonly name = 'DatabaseConnectionError';
}

export interface DatabaseConnectionInfo {
  database: string;
  schema: string;
  serverVersion: string;
  latencyMs: number;
}

/** Runs a trivial query and returns server details, or throws a sanitised error. */
export async function checkDatabaseConnection(
  client: PrismaClient,
): Promise<DatabaseConnectionInfo> {
  const started = performance.now();
  try {
    const rows = await client.$queryRaw<{ database: string; version: string }[]>`
      SELECT current_database() AS database, current_setting('server_version') AS version`;
    const row = rows[0];
    return {
      database: row?.database ?? 'unknown',
      schema: getClientSchema(client),
      serverVersion: row?.version ?? 'unknown',
      latencyMs: Math.round(performance.now() - started),
    };
  } catch (error) {
    throw new DatabaseConnectionError(`Cannot reach the database: ${describeDatabaseError(error)}`);
  }
}

/** Maps driver errors to safe messages that never include credentials or the URL. */
export function describeDatabaseError(error: unknown): string {
  const err = error as { code?: string; cause?: { code?: string }; message?: string };
  const code = err?.code ?? err?.cause?.code;
  switch (code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return 'host not found (check the DATABASE_URL host)';
    case 'ECONNREFUSED':
      return 'connection refused';
    case 'ETIMEDOUT':
      return 'connection timed out';
    case '28P01':
      return 'authentication failed (check the DATABASE_URL user/password)';
    case '3D000':
      return 'database does not exist';
    case '28000':
      return 'access not authorised (check the role and SSL settings)';
    default:
      return code
        ? `driver error ${code}`
        : (err?.message ?? 'unknown error').replace(/postgres(ql)?:\/\/\S+/g, (url) =>
            redactDatabaseUrl(url),
          );
  }
}
