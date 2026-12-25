/**
 * Helpers for PostgreSQL connection URLs. None of these functions ever log or
 * return credentials except as part of the URL the caller already holds.
 */

/** Postgres schema used when the URL has no `?schema=` parameter. */
export const DEFAULT_DATABASE_SCHEMA = 'public';

const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * Neon serves a PgBouncer pool at `<endpoint>-pooler.<region>.neon.tech` and the
 * direct (session) connection at `<endpoint>.<region>.neon.tech`. Prisma
 * migrations need the direct connection. For any non-Neon URL the input is
 * returned unchanged.
 */
export function toNeonDirectUrl(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  const [endpoint, ...rest] = url.hostname.split('.');
  if (!endpoint?.endsWith('-pooler') || !url.hostname.endsWith('.neon.tech')) return databaseUrl;
  url.hostname = [endpoint.slice(0, -'-pooler'.length), ...rest].join('.');
  return url.toString();
}

/**
 * URL used by the Prisma CLI (migrate, db execute). Explicit
 * DIRECT_DATABASE_URL wins; otherwise a Neon pooled URL is converted to its
 * direct endpoint; otherwise DATABASE_URL is used as-is.
 */
export function resolveMigrationDatabaseUrl(env: {
  DATABASE_URL?: string | undefined;
  DIRECT_DATABASE_URL?: string | undefined;
}): string | undefined {
  if (env.DIRECT_DATABASE_URL?.trim()) return env.DIRECT_DATABASE_URL;
  if (env.DATABASE_URL?.trim()) return toNeonDirectUrl(env.DATABASE_URL);
  return undefined;
}

/**
 * Splits Prisma's `?schema=` convention from a connection URL. The returned
 * connection string no longer contains `schema` (the `pg` driver does not
 * understand it); the schema is passed to the Prisma adapter instead.
 */
export function splitDatabaseSchema(databaseUrl: string): {
  connectionString: string;
  schema: string;
} {
  const url = new URL(databaseUrl);
  const schema = url.searchParams.get('schema') ?? DEFAULT_DATABASE_SCHEMA;
  if (!SCHEMA_NAME.test(schema)) {
    throw new Error('DATABASE_URL has an invalid ?schema= value (expected [a-z_][a-z0-9_]*)');
  }
  url.searchParams.delete('schema');
  return { connectionString: url.toString(), schema };
}

/** Returns a URL safe for logs: credentials removed, query string dropped. */
export function redactDatabaseUrl(databaseUrl: string): string {
  try {
    const url = new URL(databaseUrl);
    return `${url.protocol}//***@${url.host}${url.pathname}`;
  } catch {
    return '<invalid database URL>';
  }
}
