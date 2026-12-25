import type { CommerceErrorCode, Issue, Result } from '@twiggy/commerce';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';

/**
 * Error envelope (docs/API_CONTRACT.md §6):
 *   { "error": { "code", "message", "requestId", "details"?, "violations"? } }
 * Messages are safe for clients: no stack traces, SQL, hashes or secrets.
 */

export type ApiErrorCode =
  | CommerceErrorCode
  | 'UNAUTHORIZED'
  | 'INVALID_CREDENTIALS'
  | 'EMAIL_TAKEN'
  | 'NOT_FOUND'
  | 'ADDRESS_NOT_FOUND'
  | 'ADDRESS_OUTSIDE_CITY'
  | 'ADDRESS_CITY_CONFLICT'
  | 'RATE_LIMITED'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'INTERNAL_ERROR';

export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
    readonly violations: Issue[] = [],
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

const STATUS: Partial<Record<ApiErrorCode, number>> = {
  // 400: malformed or invalid input
  VALIDATION_ERROR: 400,
  INVALID_FILTERS: 400,
  QUANTITY_INVALID: 400,
  ORDER_AMOUNT_INVALID: 400,
  USER_ALLERGEN_UNKNOWN: 400,
  USER_ALLERGENS_INVALID: 400,
  USER_DIET_INVALID: 400,
  USER_BUDGET_INVALID: 400,
  CONFIRMATION_REQUIRED: 400,
  CONFIRMATION_INVALID: 400,
  ADDRESS_OUTSIDE_CITY: 400,
  // 401
  UNAUTHORIZED: 401,
  INVALID_CREDENTIALS: 401,
  USER_NOT_FOUND: 401,
  // 404: unknown or not owned (indistinguishable on purpose)
  NOT_FOUND: 404,
  RESTAURANT_NOT_FOUND: 404,
  DISH_NOT_FOUND: 404,
  CART_ITEM_NOT_FOUND: 404,
  ORDER_NOT_FOUND: 404,
  ADDRESS_NOT_FOUND: 404,
  // 409: the request conflicts with current state
  EMAIL_TAKEN: 409,
  CART_RESTAURANT_CONFLICT: 409,
  CONFIRMATION_EXPIRED: 409,
  CONFIRMATION_CONSUMED: 409,
  CONFIRMATION_INVALIDATED: 409,
  CART_CHANGED: 409,
  PRICE_CHANGED: 409,
  ADDRESS_CHANGED: 409,
  RESTRICTIONS_CHANGED: 409,
  HIGH_VALUE_APPROVAL_REQUIRED: 409,
  APPROVAL_NOT_REQUIRED: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
  ORDER_NOT_CANCELLABLE: 409,
  INVALID_STATUS_TRANSITION: 409,
  ADDRESS_CITY_CONFLICT: 409,
  CART_EMPTY: 409,
  // 413 / 415 / 429 / 500
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
};

/**
 * HTTP status for an error code. Policy refusals (diet, allergens, availability,
 * city, data integrity) default to 422: the request is well-formed but not allowed.
 */
export function statusFor(code: ApiErrorCode): number {
  return STATUS[code] ?? 422;
}

export function apiError(
  code: ApiErrorCode,
  message: string,
  details: Record<string, unknown> = {},
  violations: Issue[] = [],
): ApiError {
  return new ApiError(statusFor(code), code, message, details, violations);
}

/** Unwraps a commerce Result or throws its error with the mapped HTTP status. */
export function unwrap<T>(result: Result<T>): T {
  if (result.ok) return result.data;
  const { code, message, details, violations } = result.error;
  throw apiError(code, message, details, violations);
}

/** Validates input with a Zod schema, throwing a structured VALIDATION_ERROR. */
export function parseInput<S extends z.ZodType>(
  schema: S,
  value: unknown,
  code: ApiErrorCode = 'VALIDATION_ERROR',
): z.output<S> {
  const result = schema.safeParse(value ?? {});
  if (result.success) return result.data;
  throw apiError(code, 'The request is invalid.', {
    problems: result.error.issues.map((i) => ({
      field: i.path.map(String).join('.') || '(body)',
      message: i.message,
    })),
  });
}

const SENSITIVE = [
  /tg[ct]_[A-Za-z0-9_-]{20,}/g, // bearer tokens and confirmation IDs
  /\b[0-9a-f]{40,}\b/gi, // hashes
  /\$argon2[^\s"']*/g, // password hashes
  /postgres(ql)?:\/\/\S+/g, // connection strings
];

/** Removes token-, hash- and URL-shaped strings before anything is logged. */
export function redact(text: string): string {
  return SENSITIVE.reduce((acc, pattern) => acc.replace(pattern, '[redacted]'), text);
}

function send(request: FastifyRequest, reply: FastifyReply, error: ApiError): FastifyReply {
  for (const [name, value] of Object.entries(error.headers)) reply.header(name, value);
  const body: Record<string, unknown> = {
    code: error.code,
    message: error.message,
    requestId: request.id,
  };
  if (Object.keys(error.details).length > 0) body.details = error.details;
  if (error.violations.length > 0) body.violations = error.violations;
  return reply.code(error.statusCode).send({ error: body });
}

export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError | ApiError | Error, request, reply) => {
    if (error instanceof ApiError) return send(request, reply, error);
    const status = (error as FastifyError).statusCode;
    if (status === 429) {
      return send(
        request,
        reply,
        new ApiError(429, 'RATE_LIMITED', 'Too many requests. Try again shortly.'),
      );
    }
    if (status === 413) {
      return send(
        request,
        reply,
        new ApiError(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large.'),
      );
    }
    if (status === 415) {
      return send(
        request,
        reply,
        new ApiError(
          415,
          'UNSUPPORTED_MEDIA_TYPE',
          'Send JSON with Content-Type: application/json.',
        ),
      );
    }
    if (status !== undefined && status >= 400 && status < 500) {
      return send(
        request,
        reply,
        new ApiError(400, 'VALIDATION_ERROR', 'The request is malformed.'),
      );
    }
    request.log.error(
      {
        errName: error.name,
        errCode: (error as { code?: string }).code,
        errMessage: redact(String(error.message)).slice(0, 500),
      },
      'unhandled error',
    );
    return send(
      request,
      reply,
      new ApiError(500, 'INTERNAL_ERROR', 'Something went wrong. Please try again.'),
    );
  });

  app.setNotFoundHandler((request, reply) =>
    send(request, reply, new ApiError(404, 'NOT_FOUND', 'No such endpoint.')),
  );
}
