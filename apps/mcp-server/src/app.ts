import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';

export const SERVICE_NAME = 'mcp-server';

/**
 * Builds the mcp-server HTTP service.
 * Phase 1 exposes only the infrastructure health check; the MCP SDK, bearer auth and the eight tools are added in Phase 6.
 */
export function buildApp(options: FastifyServerOptions = {}): FastifyInstance {
  const app = Fastify(options);

  app.get('/health', async () => ({ status: 'ok', service: SERVICE_NAME }));

  return app;
}
