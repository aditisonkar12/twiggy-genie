import { commerceConfigFromEnv } from '@twiggy/commerce';
import { EnvValidationError, loadRootEnvFile, mcpServerEnvSchema, parseEnv } from '@twiggy/config';
import { disconnectPrismaClient, getPrismaClient } from '@twiggy/database';
import { buildMcpApp, SERVICE_NAME } from './app.js';

loadRootEnvFile();

function loadEnv() {
  try {
    return parseEnv(SERVICE_NAME, mcpServerEnvSchema);
  } catch (error) {
    if (error instanceof EnvValidationError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
}

const env = loadEnv();
const app = buildMcpApp({
  prisma: getPrismaClient(),
  commerce: commerceConfigFromEnv(env),
  authSecret: env.AUTH_SECRET,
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
  await app.listen({ host: env.HOST, port: env.MCP_PORT });
} catch (error) {
  app.log.error(error, 'failed to start');
  process.exit(1);
}
