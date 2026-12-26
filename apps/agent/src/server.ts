import { agentEnvSchema, EnvValidationError, loadRootEnvFile, parseEnv } from '@twiggy/config';
import { disconnectPrismaClient, getPrismaClient } from '@twiggy/database';
import { buildApp, SERVICE_NAME } from './app.js';
import { createConfiguredProvider } from './llm/factory.js';
import type { LlmProvider } from './llm/types.js';

loadRootEnvFile();

function loadEnv() {
  try {
    return parseEnv(SERVICE_NAME, agentEnvSchema);
  } catch (error) {
    if (error instanceof EnvValidationError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
}

const env = loadEnv();
// The schema guarantees the selected provider's key. It is passed to the
// provider only and never logged. OpenRouter starts only after its model's
// free pricing is verified; there is no fallback to another provider.
let provider: LlmProvider;
try {
  provider = (await createConfiguredProvider(env)).provider;
} catch (error) {
  console.error(`agent: ${error instanceof Error ? error.message : 'provider setup failed'}`);
  process.exit(1);
}

const app = buildApp({
  prisma: getPrismaClient(),
  authSecret: env.AUTH_SECRET,
  provider,
  mcpUrl: env.MCP_URL,
  mcpTimeoutMs: env.MCP_TOOL_TIMEOUT_MS,
  agent: { maxToolSteps: env.AGENT_MAX_TOOL_STEPS, historyTurns: env.AGENT_HISTORY_TURNS },
  corsOrigins: env.CORS_ORIGINS ?? [env.APP_URL],
  trustProxy: env.TRUST_PROXY,
  rateLimitPerMinute: env.RATE_LIMIT_AGENT_PER_MINUTE,
  logger: {
    level: env.LOG_LEVEL,
    redact: ['req.headers.authorization', 'req.headers.cookie'],
  },
});

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close();
    await disconnectPrismaClient();
    process.exit(0);
  } catch (error) {
    app.log.error(
      { err: error instanceof Error ? error.message : 'unknown' },
      'error during shutdown',
    );
    process.exit(1);
  }
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

try {
  app.log.info({ provider: provider.name, model: provider.model }, 'starting agent');
  await app.listen({ host: env.HOST, port: env.AGENT_PORT });
} catch (error) {
  app.log.error({ err: error instanceof Error ? error.message : 'unknown' }, 'failed to start');
  process.exit(1);
}
