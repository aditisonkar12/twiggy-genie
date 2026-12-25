import { normalizeIP } from '@fastify/rate-limit';
import type { FastifyRequest } from 'fastify';

/**
 * Rate-limit key: the client address, normalized exactly like the plugin's
 * default (IPv6 grouped by /64). The default generator throws a TypeError when
 * `request.ip` is undefined, which happens when the client disconnects while an
 * earlier asynchronous onRequest hook (CORS origin check) is still running;
 * that surfaced as an "unhandled error" 500. Such requests (the client is gone)
 * share one fallback bucket; every connected request keeps its own key.
 */
export const DISCONNECTED_CLIENT_KEY = 'client-disconnected';

export function rateLimitKey(request: FastifyRequest): string {
  const ip = request.ip ?? request.raw.socket?.remoteAddress;
  return ip ? normalizeIP(ip) : DISCONNECTED_CLIENT_KEY;
}
