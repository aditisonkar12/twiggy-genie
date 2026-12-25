import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';

export const SERVICE_NAME = 'agent';

/**
 * Builds the agent HTTP service.
 * Phase 1 exposes only the infrastructure health check; the LLM provider abstraction and chat streaming are added in Phase 7.
 */
export function buildApp(options: FastifyServerOptions = {}): FastifyInstance {
  const app = Fastify(options);

  app.get('/health', async () => ({ status: 'ok', service: SERVICE_NAME }));

  return app;
}
