import { commerceConfigFromEnv } from '@twiggy/commerce';
import { apiEnvSchema, EnvValidationError, loadRootEnvFile, parseEnv } from '@twiggy/config';
import { disconnectPrismaClient, getPrismaClient } from '@twiggy/database';
import { buildApp } from './app.js';

loadRootEnvFile();

function loadEnv() {
  try {
    return parseEnv('api', apiEnvSchema);
  } catch (error) {
    if (error instanceof EnvValidationError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
}

const env = loadEnv();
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

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close();
    await disconnectPrismaClient();
    process.exit(0);
  } catch (error) {
    app.log.error(error, 'error during shutdown');
    process.exit(1);
  }
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

try {
  await app.listen({ host: env.HOST, port: env.API_PORT });
} catch (error) {
  app.log.error(error, 'failed to start');
  process.exit(1);
}
