import { randomUUID } from 'node:crypto';
import rateLimit from '@fastify/rate-limit';
import { type CommerceConfig, createCommerceService } from '@twiggy/commerce';
import type { PrismaClient } from '@twiggy/database';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { registerMcpEndpoint } from './endpoint.js';

export const SERVICE_NAME = 'mcp-server';

export interface McpAppOptions {
  prisma: PrismaClient;
  commerce: CommerceConfig;
  authSecret: string;
  now?: () => Date;
  logger?: FastifyServerOptions['logger'];
  /** Per-IP requests per minute (default 600). */
  rateLimitPerMinute?: number;
}

/** Standalone MCP server: /health plus the same /mcp endpoint the REST API mounts. */
export function buildMcpApp(options: McpAppOptions): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 256 * 1024,
    requestIdHeader: false,
    genReqId: () => `req_${randomUUID()}`,
  });
  // JSON only (Fastify also parses text/plain by default).
  app.removeContentTypeParser('text/plain');
  const now = options.now ?? (() => new Date());

  app.register(rateLimit, {
    global: true,
    max: options.rateLimitPerMinute ?? 600,
    timeWindow: '1 minute',
  });
  app.get('/health', async () => ({ status: 'ok', service: SERVICE_NAME }));
  app.register(async (scope) => {
    registerMcpEndpoint(scope, {
      prisma: options.prisma,
      authSecret: options.authSecret,
      now,
      commerce: createCommerceService({ prisma: options.prisma, config: options.commerce, now }),
    });
  });
  return app;
}
