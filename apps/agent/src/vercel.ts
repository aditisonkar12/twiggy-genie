import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { settleRunningTurns } from './inflight.js';
import { createAgentFromEnv } from './runtime.js';

/*
 * Vercel Function entry for the agent (wired by api/index.mjs). The app is built
 * once per function instance, on its first request, and never calls listen():
 * each request is handed to Fastify's own request handler, so routing, hooks,
 * authentication, rate limits and streaming behave as on the long-running server.
 * A configuration error (EnvValidationError, matched by name so a duplicated
 * module copy cannot hide it) answers 500 with a generic envelope; the log line names
 * the invalid variables only, never their values.
 */

let ready: Promise<FastifyInstance> | null = null;

function app(): Promise<FastifyInstance> {
  ready ??= createAgentFromEnv()
    .then((r) => r.app)
    .then(async (built) => {
      await built.ready();
      return built;
    });
  ready.catch(() => {
    ready = null; // retry on the next request instead of caching the failure
  });
  return ready;
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let instance: FastifyInstance;
  try {
    instance = await app();
  } catch (error) {
    console.error(
      error instanceof Error && error.name === 'EnvValidationError'
        ? error.message
        : `agent: startup failed (${error instanceof Error ? error.name : 'unknown'})`,
    );
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(
      JSON.stringify({
        error: { code: 'SERVICE_UNAVAILABLE', message: 'The service is not available.' },
      }),
    );
    return;
  }
  const closed = new Promise<void>((resolve) => res.once('close', () => resolve()));
  instance.server.emit('request', req, res);
  // Keep the invocation alive until the response has closed (the SSE stream
  // ended or the client left) AND every turn this instance is running has
  // finished: a turn completes a started state-changing call after a disconnect.
  await closed;
  await settleRunningTurns();
}
