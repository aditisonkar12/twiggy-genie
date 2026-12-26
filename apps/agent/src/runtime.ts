import { type AgentEnv, agentEnvSchema, loadRootEnvFile, parseEnv } from '@twiggy/config';
import { getPrismaClient } from '@twiggy/database';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { createConfiguredProvider } from './llm/factory.js';
import type { LlmProvider } from './llm/types.js';

/*
 * Builds the agent from validated environment configuration. Shared by the
 * long-running server (server.ts) and the Vercel Function handler (vercel.ts).
 * The schema guarantees the selected provider's key; it is passed to the
 * provider only and never logged. There is no fallback to another provider.
 * Throws EnvValidationError (names only) or the provider's configuration error.
 */
export async function createAgentFromEnv(): Promise<{
  app: FastifyInstance;
  env: AgentEnv;
  provider: LlmProvider;
}> {
  loadRootEnvFile();
  const env = parseEnv('agent', agentEnvSchema);
  const { provider } = await createConfiguredProvider(env);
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
  return { app, env, provider };
}
