import { formatInr, HIGH_VALUE_APPROVAL_THRESHOLD_PAISE } from '@twiggy/shared';
import { type PolicyViolation, REASON_CODES, violation } from './reasons.js';

/**
 * All amounts are integer paise (₹1 = 100 paise). Conversions from rupees use
 * rupeesToPaise from @twiggy/shared; nothing here does floating-point money math.
 */

/** Maximum quantity of one dish in one order line (business rule; the DB backstop is 100). */
export const MAX_QUANTITY_PER_LINE = 50;

export interface OrderLineInput {
  /** Identifier used only in messages, e.g. the dish ID. */
  id: string;
  unitPricePaise: number;
  quantity: number;
}

export type OrderTotalsResult =
  | {
      ok: true;
      subtotalPaise: number;
      deliveryFeePaise: number;
      totalPaise: number;
      itemCount: number;
    }
  | { ok: false; violations: PolicyViolation[] };

const isPaise = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Sums order lines exactly. Rejects non-integer/negative prices and invalid quantities. */
export function calculateOrderTotals(
  lines: readonly OrderLineInput[],
  deliveryFeePaise = 0,
): OrderTotalsResult {
  const violations: PolicyViolation[] = [];
  if (!isPaise(deliveryFeePaise)) {
    violations.push(
      violation(
        REASON_CODES.ORDER_AMOUNT_INVALID,
        'The delivery fee must be a non-negative whole number of paise.',
        {
          field: 'deliveryFeePaise',
        },
      ),
    );
  }
  let subtotal = 0;
  let itemCount = 0;
  for (const line of lines) {
    if (!isPaise(line.unitPricePaise) || line.unitPricePaise === 0) {
      violations.push(
        violation(REASON_CODES.ORDER_AMOUNT_INVALID, `Line ${line.id} has an invalid unit price.`, {
          lineId: line.id,
          field: 'unitPricePaise',
        }),
      );
      continue;
    }
    if (
      !Number.isSafeInteger(line.quantity) ||
      line.quantity < 1 ||
      line.quantity > MAX_QUANTITY_PER_LINE
    ) {
      violations.push(
        violation(
          REASON_CODES.QUANTITY_INVALID,
          `Line ${line.id} quantity must be a whole number from 1 to ${MAX_QUANTITY_PER_LINE}.`,
          { lineId: line.id, quantity: line.quantity, max: MAX_QUANTITY_PER_LINE },
        ),
      );
      continue;
    }
    subtotal += line.unitPricePaise * line.quantity;
    itemCount += line.quantity;
  }
  if (!Number.isSafeInteger(subtotal + (isPaise(deliveryFeePaise) ? deliveryFeePaise : 0))) {
    violations.push(
      violation(REASON_CODES.ORDER_AMOUNT_INVALID, 'The order total is too large.', {}),
    );
  }
  if (violations.length > 0) return { ok: false, violations };
  return {
    ok: true,
    subtotalPaise: subtotal,
    deliveryFeePaise,
    totalPaise: subtotal + deliveryFeePaise,
    itemCount,
  };
}

export type UserBudgetEvaluation =
  | { status: 'no_budget'; totalPaise: number; approvalRequired: false }
  | {
      status: 'within_budget';
      totalPaise: number;
      budgetPaise: number;
      remainingPaise: number;
      approvalRequired: false;
    }
  | {
      status: 'over_budget';
      totalPaise: number;
      budgetPaise: number;
      overByPaise: number;
      /** The user must explicitly accept going over their own budget. */
      approvalRequired: true;
      violation: PolicyViolation;
    }
  | { status: 'invalid'; approvalRequired: false; violation: PolicyViolation };

/**
 * A. The user's own stated budget (a preference, not a dataset field).
 * Exceeding it is NOT a hard rejection: it returns `over_budget` with the exact
 * overage and `approvalRequired: true`, so the user is asked rather than refused.
 * Exactly at the budget is within budget.
 */
export function evaluateUserBudget(
  totalPaise: number,
  budgetPaise: number | null | undefined,
): UserBudgetEvaluation {
  if (!isPaise(totalPaise)) {
    return {
      status: 'invalid',
      approvalRequired: false,
      violation: violation(
        REASON_CODES.ORDER_AMOUNT_INVALID,
        'The order total must be a non-negative whole number of paise.',
        {
          field: 'totalPaise',
        },
      ),
    };
  }
  if (budgetPaise === null || budgetPaise === undefined) {
    return { status: 'no_budget', totalPaise, approvalRequired: false };
  }
  if (!isPaise(budgetPaise) || budgetPaise === 0) {
    return {
      status: 'invalid',
      approvalRequired: false,
      violation: violation(
        REASON_CODES.USER_BUDGET_INVALID,
        'The user budget must be a positive whole number of paise.',
        {
          field: 'budgetPaise',
        },
      ),
    };
  }
  if (totalPaise <= budgetPaise) {
    return {
      status: 'within_budget',
      totalPaise,
      budgetPaise,
      remainingPaise: budgetPaise - totalPaise,
      approvalRequired: false,
    };
  }
  const overByPaise = totalPaise - budgetPaise;
  return {
    status: 'over_budget',
    totalPaise,
    budgetPaise,
    overByPaise,
    approvalRequired: true,
    violation: violation(
      REASON_CODES.BUDGET_EXCEEDED,
      `The total ${formatInr(totalPaise)} is ${formatInr(overByPaise)} over the budget of ${formatInr(budgetPaise)}.`,
      { totalPaise, budgetPaise, overByPaise },
    ),
  };
}

export type HighValueEvaluation =
  | { approvalRequired: false; totalPaise: number; thresholdPaise: number }
  | {
      approvalRequired: true;
      totalPaise: number;
      thresholdPaise: number;
      violation: PolicyViolation;
    };

/**
 * B. Hard high-value rule: a total STRICTLY greater than ₹2,000 (200000 paise)
 * requires an additional explicit approval recorded by the backend. Exactly
 * ₹2,000 does not. This function only reports the requirement; a chat message
 * such as "yes" is never approval. Recording/enforcing approval is done by the
 * order-confirmation workflow (Phase 4).
 */
export function evaluateHighValueApproval(totalPaise: number): HighValueEvaluation {
  const thresholdPaise = HIGH_VALUE_APPROVAL_THRESHOLD_PAISE;
  // Fail closed: an invalid total cannot be shown to be under the threshold.
  if (!isPaise(totalPaise) || totalPaise > thresholdPaise) {
    return {
      approvalRequired: true,
      totalPaise,
      thresholdPaise,
      violation: violation(
        REASON_CODES.HIGH_VALUE_APPROVAL_REQUIRED,
        isPaise(totalPaise)
          ? `The total ${formatInr(totalPaise)} is above ${formatInr(thresholdPaise)}; explicit additional approval is required.`
          : 'The order total is invalid; it cannot be shown to be under the approval threshold.',
        { totalPaise, thresholdPaise },
      ),
    };
  }
  return { approvalRequired: false, totalPaise, thresholdPaise };
}

export interface OrderAmountEvaluation {
  totals: Extract<OrderTotalsResult, { ok: true }>;
  budget: UserBudgetEvaluation;
  highValue: HighValueEvaluation;
  /** Every approval the user must give before placement (empty when none). */
  approvalsRequired: ('BUDGET_EXCEEDED' | 'HIGH_VALUE_APPROVAL_REQUIRED')[];
}

/** Totals + both money policies in one call. Returns violations if the amounts are invalid. */
export function evaluateOrderAmount(input: {
  lines: readonly OrderLineInput[];
  deliveryFeePaise?: number;
  budgetPaise?: number | null;
}): { ok: true; evaluation: OrderAmountEvaluation } | { ok: false; violations: PolicyViolation[] } {
  const totals = calculateOrderTotals(input.lines, input.deliveryFeePaise ?? 0);
  if (!totals.ok) return totals;
  const budget = evaluateUserBudget(totals.totalPaise, input.budgetPaise);
  if (budget.status === 'invalid') return { ok: false, violations: [budget.violation] };
  const highValue = evaluateHighValueApproval(totals.totalPaise);
  const approvalsRequired: OrderAmountEvaluation['approvalsRequired'] = [];
  if (budget.approvalRequired) approvalsRequired.push('BUDGET_EXCEEDED');
  if (highValue.approvalRequired) approvalsRequired.push('HIGH_VALUE_APPROVAL_REQUIRED');
  return { ok: true, evaluation: { totals, budget, highValue, approvalsRequired } };
}
