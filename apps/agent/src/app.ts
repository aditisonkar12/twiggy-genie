import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { parseAuthorizationHeader, verifyBearerToken } from '@twiggy/auth';
import type { PrismaClient } from '@twiggy/database';
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify';
import type { AgentConfig, AgentDeps } from './agent.js';
import { ConversationStore } from './conversation/store.js';
import type { LlmProvider } from './llm/types.js';
import { connectMcp, type McpToolClient } from './mcp/client.js';
import { rateLimitKey } from './rate-limit-key.js';
import { AgentHttpError, registerConversationRoutes } from './routes.js';

export const SERVICE_NAME = 'agent';

export interface AgentAppOptions {
  prisma: PrismaClient;
  authSecret: string;
  provider: LlmProvider;
  /** MCP Streamable HTTP endpoint (MCP_URL). */
  mcpUrl: string;
  mcpTimeoutMs?: number;
  agent?: Partial<AgentConfig>;
  /** Exact browser origins allowed by CORS. */
  corsOrigins?: string[];
  trustProxy?: boolean;
  rateLimitPerMinute?: number;
  now?: () => Date;
  logger?: FastifyServerOptions['logger'];
  /** Tests only: replace the MCP connection factory. */
  connectMcp?: (token: string) => Promise<McpToolClient>;
}

export const DEFAULT_AGENT_CONFIG: AgentConfig = {
  maxToolSteps: 8,
  historyTurns: 20,
  fullResultTurns: 2,
};

export function buildApp(options: AgentAppOptions): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 16 * 1024,
    trustProxy: options.trustProxy ?? false,
    requestIdHeader: false,
    genReqId: () => `req_${randomUUID()}`,
  });
  const now = options.now ?? (() => new Date());
  const mcpTimeoutMs = options.mcpTimeoutMs ?? 30_000;

  const deps: AgentDeps = {
    store: new ConversationStore(options.prisma),
    provider: options.provider,
    connectMcp:
      options.connectMcp ??
      ((token) => connectMcp({ url: options.mcpUrl, token, timeoutMs: mcpTimeoutMs })),
    now,
    config: { ...DEFAULT_AGENT_CONFIG, ...options.agent },
    log: app.log,
  };

  app.removeContentTypeParser('text/plain');
  app.decorateRequest('genie', null);

  /** Framework errors mapped to the error envelope; messages never echo internals. */
  const FRAMEWORK_ERRORS: Record<number, [number, string, string]> = {
    429: [429, 'RATE_LIMITED', 'Too many requests. Try again shortly.'],
    413: [413, 'PAYLOAD_TOO_LARGE', 'The request body is too large.'],
    415: [415, 'UNSUPPORTED_MEDIA_TYPE', 'Send application/json.'],
  };

  app.setErrorHandler((error: FastifyError | AgentHttpError, request, reply) => {
    const envelope = (status: number, code: string, message: string) =>
      reply.code(status).send({ error: { code, message, requestId: request.id } });
    if (error instanceof AgentHttpError) {
      if (error.statusCode === 401) reply.header('www-authenticate', 'Bearer');
      return envelope(error.statusCode, error.code, error.message);
    }
    const status = error.statusCode ?? 500;
    const known = FRAMEWORK_ERRORS[status];
    if (known) return envelope(...known);
    if (status >= 400 && status < 500)
      return envelope(400, 'VALIDATION_ERROR', 'The request is invalid.');
    request.log.error({ err: error.message }, 'unhandled error');
    return envelope(500, 'INTERNAL_ERROR', 'Something went wrong. Please try again.');
  });

  app.setNotFoundHandler((request, reply) =>
    reply
      .code(404)
      .send({ error: { code: 'NOT_FOUND', message: 'Route not found.', requestId: request.id } }),
  );

  app.register(cors, {
    origin: (origin, callback) =>
      callback(null, !origin || (options.corsOrigins ?? []).includes(origin)),
    methods: ['GET', 'POST'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Last-Event-ID'],
    exposedHeaders: ['X-Request-Id'],
    credentials: false,
    maxAge: 600,
  });

  app.register(rateLimit, {
    global: true,
    max: options.rateLimitPerMinute ?? 60,
    timeWindow: '1 minute',
    keyGenerator: rateLimitKey,
    allowList: (request) => request.url === '/health',
  });

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('cache-control', 'no-store');
    reply.header('x-request-id', request.id);
    return payload;
  });

  app.get('/health', async () => ({ status: 'ok', service: SERVICE_NAME }));

  app.register(async (scope) => {
    scope.addHook('onRequest', async (request) => {
      const token = parseAuthorizationHeader(request.headers.authorization);
      const verified = await verifyBearerToken(
        { prisma: options.prisma, authSecret: options.authSecret, now },
        token,
      );
      if (!verified || !token)
        throw new AgentHttpError(401, 'UNAUTHORIZED', 'A valid bearer token is required.');
      request.genie = { userId: verified.userId, token };
    });
    registerConversationRoutes(scope, deps);
  });

  return app;
}
