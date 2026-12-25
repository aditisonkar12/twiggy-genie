/**
 * Stable, machine-readable reason codes returned by every guardrail.
 * Codes that also appear in docs/API_CONTRACT.md §6 are reused verbatim so
 * later phases can surface them without translation. Never rename a code:
 * clients and tests match on them.
 */
export const REASON_CODES = {
  // Diet
  DIET_CONFLICT: 'DIET_CONFLICT',
  DIET_JAIN_CONFLICT: 'DIET_JAIN_CONFLICT',
  DISH_DIET_DATA_INVALID: 'DISH_DIET_DATA_INVALID',
  USER_DIET_INVALID: 'USER_DIET_INVALID',
  // Allergens
  ALLERGEN_CONFLICT: 'ALLERGEN_CONFLICT',
  DISH_ALLERGEN_DATA_INVALID: 'DISH_ALLERGEN_DATA_INVALID',
  USER_ALLERGEN_UNKNOWN: 'USER_ALLERGEN_UNKNOWN',
  USER_ALLERGENS_INVALID: 'USER_ALLERGENS_INVALID',
  // Amounts, budget and approval
  ORDER_AMOUNT_INVALID: 'ORDER_AMOUNT_INVALID',
  QUANTITY_INVALID: 'QUANTITY_INVALID',
  USER_BUDGET_INVALID: 'USER_BUDGET_INVALID',
  BUDGET_EXCEEDED: 'BUDGET_EXCEEDED',
  HIGH_VALUE_APPROVAL_REQUIRED: 'HIGH_VALUE_APPROVAL_REQUIRED',
  // Restaurant availability
  RESTAURANT_CLOSED: 'RESTAURANT_CLOSED',
  RESTAURANT_NOT_OPEN_NOW: 'RESTAURANT_NOT_OPEN_NOW',
  RESTAURANT_HOURS_INVALID: 'RESTAURANT_HOURS_INVALID',
  RESTAURANT_DATA_INVALID: 'RESTAURANT_DATA_INVALID',
  EVALUATION_CONTEXT_INVALID: 'EVALUATION_CONTEXT_INVALID',
} as const;

export type ReasonCode = (typeof REASON_CODES)[keyof typeof REASON_CODES];

/**
 * One reason a policy check did not pass.
 * `message` is safe to show a user: it is built only from structured fields
 * and IDs, never from untrusted dataset text such as names or descriptions.
 */
export interface PolicyViolation {
  code: ReasonCode;
  message: string;
  details: Record<string, unknown>;
}

/** Result of a hard policy: `allowed` is false whenever any violation exists. */
export interface PolicyDecision {
  allowed: boolean;
  violations: PolicyViolation[];
}

export function violation(
  code: ReasonCode,
  message: string,
  details: Record<string, unknown> = {},
): PolicyViolation {
  return { code, message, details };
}

export function decide(violations: PolicyViolation[]): PolicyDecision {
  return { allowed: violations.length === 0, violations };
}
