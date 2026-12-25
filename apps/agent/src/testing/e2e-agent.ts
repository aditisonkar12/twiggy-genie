/*
 * TEST-ONLY entry point for the web app's end-to-end suite (apps/web/e2e).
 * It runs the REAL agent app (routes, auth, policy, MCP client, persistence,
 * SSE) exactly as server.ts does, except that the language model is the
 * deterministic scripted Genie (genie-script.ts) instead of Anthropic: no API
 * key is available in this environment and tests must not make paid calls.
 * It refuses to start against the application schema.
 *
 * Env: DATABASE_URL (must contain ?schema=twiggy_test_...), AUTH_SECRET,
 *      MCP_URL, AGENT_PORT, E2E_STEP_DELAY_MS (optional, default 0).
 */
import { createPrismaClient } from '@twiggy/database';
import { buildApp } from '../app.js';
import { createMockProvider } from '../llm/mock.js';
import { genieBrain } from './genie-script.js';

const databaseUrl = process.env.DATABASE_URL ?? '';
if (!/[?&]schema=twiggy_test_/.test(databaseUrl)) {
  console.error('e2e-agent: DATABASE_URL must point at a twiggy_test_* schema');
  process.exit(1);
}
const delay = Number(process.env.E2E_STEP_DELAY_MS ?? 0);
const provider = createMockProvider((ctx) =>
  delay > 0 ? { delayMs: delay, next: genieBrain(ctx) } : genieBrain(ctx),
);
const prisma = createPrismaClient({ databaseUrl, maxConnections: 5 });
const app = buildApp({
  prisma,
  authSecret: process.env.AUTH_SECRET ?? '',
  provider,
  mcpUrl: process.env.MCP_URL ?? '',
  corsOrigins: [],
  rateLimitPerMinute: 100_000,
  logger: { level: 'warn' },
});
const port = Number(process.env.AGENT_PORT ?? 4311);
await app.listen({ host: '127.0.0.1', port });
console.log(`e2e-agent listening on ${port} (scripted model)`);
const stop = async () => {
  await app.close();
  await prisma.$disconnect();
  process.exit(0);
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
