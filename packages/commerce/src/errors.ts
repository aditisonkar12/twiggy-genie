import type { ReasonCode } from '@twiggy/guardrails';

/**
 * Commerce error codes. Guardrail reason codes (Phase 3) are reused as-is when
 * a policy is the cause; the codes below cover everything else. Codes shared
 * with docs/API_CONTRACT.md §6 are spelled identically.
 *
 * Ownership failures are reported as *_NOT_FOUND / CONFIRMATION_INVALID, never
 * as "exists but belongs to someone else", so IDs cannot be probed.
 */
export const COMMERCE_ERROR_CODES = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  INVALID_FILTERS: 'INVALID_FILTERS',
  USER_NOT_FOUND: 'USER_NOT_FOUND',
  USER_PROFILE_INVALID: 'USER_PROFILE_INVALID',
  DELIVERY_LOCATION_UNAVAILABLE: 'DELIVERY_LOCATION_UNAVAILABLE',
  RESTAURANT_NOT_FOUND: 'RESTAURANT_NOT_FOUND',
  DISH_NOT_FOUND: 'DISH_NOT_FOUND',
  DISH_NOT_IN_RESTAURANT: 'DISH_NOT_IN_RESTAURANT',
  CITY_MISMATCH: 'CITY_MISMATCH',
  CART_EMPTY: 'CART_EMPTY',
  /** Also the answer for "that line belongs to another user's cart". */
  CART_ITEM_NOT_FOUND: 'CART_ITEM_NOT_FOUND',
  CART_RESTAURANT_CONFLICT: 'CART_RESTAURANT_CONFLICT',
  CONFIRMATION_REQUIRED: 'CONFIRMATION_REQUIRED',
  /** Unknown, malformed, or another user's confirmation. */
  CONFIRMATION_INVALID: 'CONFIRMATION_INVALID',
  CONFIRMATION_EXPIRED: 'CONFIRMATION_EXPIRED',
  CONFIRMATION_CONSUMED: 'CONFIRMATION_CONSUMED',
  CONFIRMATION_INVALIDATED: 'CONFIRMATION_INVALIDATED',
  CART_CHANGED: 'CART_CHANGED',
  PRICE_CHANGED: 'PRICE_CHANGED',
  ADDRESS_CHANGED: 'ADDRESS_CHANGED',
  RESTRICTIONS_CHANGED: 'RESTRICTIONS_CHANGED',
  APPROVAL_NOT_REQUIRED: 'APPROVAL_NOT_REQUIRED',
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  ORDER_NOT_FOUND: 'ORDER_NOT_FOUND',
  ORDER_NOT_CANCELLABLE: 'ORDER_NOT_CANCELLABLE',
  INVALID_STATUS_TRANSITION: 'INVALID_STATUS_TRANSITION',
} as const;

export type CommerceOnlyCode = (typeof COMMERCE_ERROR_CODES)[keyof typeof COMMERCE_ERROR_CODES];
export type CommerceErrorCode = CommerceOnlyCode | ReasonCode;

/** One problem, from a guardrail (PolicyViolation is compatible) or from commerce itself. */
export interface Issue {
  code: CommerceErrorCode;
  message: string;
  details: Record<string, unknown>;
}

export interface CommerceError {
  code: CommerceErrorCode;
  /** Safe for users: built from IDs and structured values only, never secrets or catalog prose. */
  message: string;
  details: Record<string, unknown>;
  /** The individual problems behind this error (guardrail violations and commerce issues). */
  violations: Issue[];
}

export type Result<T> = { ok: true; data: T } | { ok: false; error: CommerceError };

export const ok = <T>(data: T): Result<T> => ({ ok: true, data });

export function fail<T = never>(
  code: CommerceErrorCode,
  message: string,
  details: Record<string, unknown> = {},
  violations: Issue[] = [],
): Result<T> {
  return { ok: false, error: { code, message, details, violations } };
}

/** Severity order used to pick the top-level code when several violations apply. */
const VIOLATION_PRIORITY: CommerceErrorCode[] = [
  'CITY_MISMATCH',
  'ALLERGEN_CONFLICT',
  'DISH_ALLERGEN_DATA_INVALID',
  'USER_ALLERGEN_UNKNOWN',
  'DIET_CONFLICT',
  'DIET_JAIN_CONFLICT',
  'DISH_DIET_DATA_INVALID',
  'USER_DIET_INVALID',
  'RESTAURANT_CLOSED',
  'RESTAURANT_DATA_INVALID',
  'RESTAURANT_HOURS_INVALID',
  'RESTAURANT_NOT_OPEN_NOW',
  'EVALUATION_CONTEXT_INVALID',
  'QUANTITY_INVALID',
  'ORDER_AMOUNT_INVALID',
];

/** Turns guardrail violations into one error whose code is the most severe violation. */
export function failFromViolations<T = never>(
  violations: Issue[],
  message: string,
  details: Record<string, unknown> = {},
): Result<T> {
  const codes = violations.map((v) => v.code);
  const code =
    VIOLATION_PRIORITY.find((c) => codes.includes(c)) ?? violations[0]?.code ?? 'VALIDATION_ERROR';
  return fail(code, message, details, violations);
}

export function issue(
  code: CommerceErrorCode,
  message: string,
  details: Record<string, unknown> = {},
): Issue {
  return { code, message, details };
}
