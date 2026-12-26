import { commerceConfigFromEnv } from '@twiggy/commerce';
import { type ApiEnv, apiEnvSchema, loadRootEnvFile, parseEnv } from '@twiggy/config';
import { getPrismaClient } from '@twiggy/database';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';

/*
 * Builds the API from validated environment configuration. Shared by the
 * long-running server (server.ts, which listens on API_PORT) and the Vercel
 * Function handler (vercel.ts, which never listens). Throws
 * EnvValidationError (variable names only, never values) on bad config.
 */
export function createApiFromEnv(): { app: FastifyInstance; env: ApiEnv } {
  loadRootEnvFile();
  const env = parseEnv('api', apiEnvSchema);
  const app = buildApp({
    prisma: getPrismaClient(),
    commerce: commerceConfigFromEnv(env),
    authSecret: env.AUTH_SECRET,
    sessionTtlSeconds: env.SESSION_TTL_SECONDS,
    evalTokenTtlSeconds: env.EVAL_TOKEN_TTL_SECONDS,
    corsOrigins: env.CORS_ORIGINS ?? [env.APP_URL],
    trustProxy: env.TRUST_PROXY,
    rateLimits: {
      globalPerMinute: env.RATE_LIMIT_GLOBAL_PER_MINUTE,
      authPerMinute: env.RATE_LIMIT_AUTH_PER_MINUTE,
      evalTokenPerMinute: env.RATE_LIMIT_EVAL_TOKEN_PER_MINUTE,
    },
    // Pino's default request serializer logs method/url/host only: never headers or bodies.
    logger: { level: env.LOG_LEVEL },
  });
  return { app, env };
}
