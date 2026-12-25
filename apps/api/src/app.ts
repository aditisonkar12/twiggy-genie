import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { type CommerceConfig, createCommerceService } from '@twiggy/commerce';
import type { PrismaClient } from '@twiggy/database';
import { registerMcpEndpoint } from '@twiggy/mcp-server';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { authenticateRequest } from './auth.js';
import type { AppDeps } from './deps.js';
import { ApiError, redact, registerErrorHandling } from './errors.js';
import { rateLimitKey } from './rate-limit-key.js';
import { accountRoutes } from './routes/account.js';
import { commerceRoutes } from './routes/commerce.js';
import { publicRoutes } from './routes/public.js';

export const SERVICE_NAME = 'api';

export interface ApiOptions {
  prisma: PrismaClient;
  commerce: CommerceConfig;
  authSecret: string;
  sessionTtlSeconds: number;
  evalTokenTtlSeconds: number;
  /** Exact browser origins allowed by CORS. Requests without an Origin header are unaffected. */
  corsOrigins: string[];
  trustProxy?: boolean;
  rateLimits?: Partial<AppDeps['rateLimits']>;
  /** Clock (injected in tests). */
  now?: () => Date;
  logger?: FastifyServerOptions['logger'];
}

/** Response keys that must never leave the API (defense in depth on top of DTOs). */
const FORBIDDEN_KEYS =
  /"(passwordHash|password_hash|tokenHash|token_hash|secretHash|secret_hash|snapshotHash|snapshot_hash|requestHash|request_hash)"/;

export function buildApp(options: ApiOptions): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 64 * 1024,
    trustProxy: options.trustProxy ?? false,
    // Never trust a client-supplied request ID.
    requestIdHeader: false,
    genReqId: () => `req_${randomUUID()}`,
  });

  const deps: AppDeps = {
    prisma: options.prisma,
    commerce: createCommerceService({
      prisma: options.prisma,
      config: options.commerce,
      ...(options.now ? { now: options.now } : {}),
    }),
    authSecret: options.authSecret,
    sessionTtlSeconds: options.sessionTtlSeconds,
    evalTokenTtlSeconds: options.evalTokenTtlSeconds,
    now: options.now ?? (() => new Date()),
    rateLimits: {
      globalPerMinute: 600,
      authPerMinute: 10,
      evalTokenPerMinute: 300,
      ...options.rateLimits,
    },
  };

  // JSON only: Fastify also parses text/plain by default; refuse it (415).
  app.removeContentTypeParser('text/plain');
  app.decorateRequest('auth', null);
  registerErrorHandling(app);

  app.register(cors, {
    origin: (origin, callback) => callback(null, !origin || options.corsOrigins.includes(origin)),
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'],
    credentials: false,
    maxAge: 600,
  });

  app.register(rateLimit, {
    global: true,
    max: deps.rateLimits.globalPerMinute,
    timeWindow: '1 minute',
    keyGenerator: rateLimitKey,
    errorResponseBuilder: (_request, context) =>
      new ApiError(429, 'RATE_LIMITED', 'Too many requests. Try again shortly.', {
        retryAfter: context.after,
      }),
  });

  // Security headers for a JSON API; responses are never cached (they may carry tokens).
  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    reply.header('cache-control', 'no-store');
    reply.header('x-request-id', request.id);
    if (typeof payload === 'string' && FORBIDDEN_KEYS.test(payload)) {
      request.log.error(
        { url: redact(request.url) },
        'blocked a response containing a forbidden field',
      );
      reply.code(500).header('content-type', 'application/json; charset=utf-8');
      return JSON.stringify({
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Something went wrong. Please try again.',
          requestId: request.id,
        },
      });
    }
    return payload;
  });

  app.get('/health', async () => ({ status: 'ok', service: SERVICE_NAME }));

  app.register(async (scope) => publicRoutes(scope, deps));

  // MCP Streamable HTTP at /mcp (MCP_URL): the same implementation as the
  // standalone MCP server, sharing this app's commerce service. It
  // authenticates every request itself with @twiggy/auth.
  app.register(async (scope) =>
    registerMcpEndpoint(scope, {
      prisma: deps.prisma,
      authSecret: deps.authSecret,
      now: deps.now,
      commerce: deps.commerce,
    }),
  );

  // Everything registered in this scope requires a valid bearer token.
  app.register(async (scope) => {
    scope.addHook('onRequest', async (request) => {
      request.auth = await authenticateRequest(request, deps);
    });
    await accountRoutes(scope, deps);
    await commerceRoutes(scope, deps);
  });

  return app;
}
