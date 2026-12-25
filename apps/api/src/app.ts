import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';

export const SERVICE_NAME = 'api';

/**
 * Builds the api HTTP service.
 * Phase 1 exposes only the infrastructure health check; the /api routes and /mcp mount are added in Phases 5-6.
 */
export function buildApp(options: FastifyServerOptions = {}): FastifyInstance {
  const app = Fastify(options);

  app.get('/health', async () => ({ status: 'ok', service: SERVICE_NAME }));

  return app;
}
