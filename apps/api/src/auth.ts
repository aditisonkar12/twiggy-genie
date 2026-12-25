import {
  type AuthContext,
  parseAuthorizationHeader,
  type VerifyDeps,
  verifyBearerToken,
} from '@twiggy/auth';
import type { FastifyRequest } from 'fastify';
import { ApiError } from './errors.js';

/*
 * Fastify glue around @twiggy/auth, the single token/password implementation
 * shared with the MCP server (see packages/auth). Re-exported here so the rest
 * of the API keeps importing from './auth.js'.
 */
export {
  type AuthContext,
  BEARER_TOKEN_PATTERN,
  hashBearerToken,
  hashPassword,
  issueToken,
  verifyAgainstDummy,
  verifyPassword,
} from '@twiggy/auth';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set only by the authenticate hook. The ONLY source of user identity. */
    auth: AuthContext | null;
  }
}

const unauthorized = () =>
  new ApiError(401, 'UNAUTHORIZED', 'A valid bearer token is required.', {}, [], {
    'www-authenticate': 'Bearer',
  });

/** Extracts the bearer token from the Authorization header, or null if absent/malformed. */
export function readBearerToken(request: FastifyRequest): string | null {
  return parseAuthorizationHeader(request.headers.authorization);
}

/**
 * Resolves the authenticated user from the bearer token. Missing, malformed,
 * unknown, expired and revoked tokens all get the same 401.
 */
export async function authenticateRequest(
  request: FastifyRequest,
  deps: VerifyDeps,
): Promise<AuthContext> {
  const auth = await verifyBearerToken(deps, readBearerToken(request));
  if (!auth) throw unauthorized();
  return auth;
}
