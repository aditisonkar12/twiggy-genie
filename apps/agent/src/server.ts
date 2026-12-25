import { agentEnvSchema, EnvValidationError, loadRootEnvFile, parseEnv } from '@twiggy/config';
import { disconnectPrismaClient, getPrismaClient } from '@twiggy/database';
import { buildApp, SERVICE_NAME } from './app.js';
import { createAnthropicProvider } from './llm/anthropic.js';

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
// The schema guarantees ANTHROPIC_API_KEY when LLM_PROVIDER=anthropic. It is
// passed to the SDK only and never logged.
const provider = createAnthropicProvider({
  apiKey: env.ANTHROPIC_API_KEY ?? '',
  model: env.LLM_MODEL,
  maxTokens: env.LLM_MAX_TOKENS,
  effort: env.LLM_EFFORT,
  timeoutMs: env.LLM_TIMEOUT_MS,
  maxRetries: env.LLM_MAX_RETRIES,
  refusalFallback: env.LLM_REFUSAL_FALLBACK,
});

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
