import { rupeesToPaise } from '@twiggy/shared';
import { describe, expect, it } from 'vitest';
import {
  calculateOrderTotals,
  evaluateHighValueApproval,
  evaluateOrderAmount,
  evaluateUserBudget,
  MAX_QUANTITY_PER_LINE,
} from './amounts.js';
import { REASON_CODES } from './reasons.js';
import { dishById } from './testing/dataset.js';

const line = (id: string, unitPricePaise: number, quantity = 1) => ({
  id,
  unitPricePaise,
  quantity,
});
const dishLine = (id: string, quantity: number) =>
  line(id, rupeesToPaise(dishById(id).price), quantity);

describe('order totals', () => {
  it('sums real dish prices and quantities exactly', () => {
    // D0001 ₹343 x2 + D0003 ₹343 x1 + D0004 ₹286 x3 = 686 + 343 + 858 = ₹1,887
    const result = calculateOrderTotals([
      dishLine('D0001', 2),
      dishLine('D0003', 1),
      dishLine('D0004', 3),
    ]);
    expect(result).toEqual({
      ok: true,
      subtotalPaise: 188700,
      deliveryFeePaise: 0,
      totalPaise: 188700,
      itemCount: 6,
    });
  });

  it('avoids floating-point traps such as ₹0.29 and ₹0.10', () => {
    expect(0.29 * 100).not.toBe(29); // the trap being avoided
    const result = calculateOrderTotals(
      [line('a', rupeesToPaise(0.29), 3), line('b', rupeesToPaise('0.10'), 7)],
      rupeesToPaise('1.15'),
    );
    expect(result).toMatchObject({ ok: true, subtotalPaise: 87 + 70, totalPaise: 157 + 115 });
    const many = calculateOrderTotals(
      Array.from({ length: 10 }, (_, i) => line(`x${i}`, rupeesToPaise('0.1'), 1)),
    );
    expect(many).toMatchObject({ totalPaise: 100 });
  });

  it('includes the delivery fee', () => {
    expect(calculateOrderTotals([line('a', 10000, 2)], 3000)).toMatchObject({
      subtotalPaise: 20000,
      totalPaise: 23000,
    });
  });

  it('rejects non-integer, negative or zero prices and invalid quantities', () => {
    const bad = calculateOrderTotals([
      line('fractional', 100.5),
      line('negative', -100),
      line('free', 0),
      line('zero-qty', 100, 0),
      line('fraction-qty', 100, 1.5),
      line('too-many', 100, MAX_QUANTITY_PER_LINE + 1),
    ]);
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.violations.map((v) => v.code)).toEqual([
      REASON_CODES.ORDER_AMOUNT_INVALID,
      REASON_CODES.ORDER_AMOUNT_INVALID,
      REASON_CODES.ORDER_AMOUNT_INVALID,
      REASON_CODES.QUANTITY_INVALID,
      REASON_CODES.QUANTITY_INVALID,
      REASON_CODES.QUANTITY_INVALID,
    ]);
    expect(calculateOrderTotals([line('a', 100)], 0.5).ok).toBe(false);
    expect(calculateOrderTotals([line('a', 100, MAX_QUANTITY_PER_LINE)]).ok).toBe(true);
  });
});

describe('user budget (soft limit, approval required when exceeded)', () => {
  const budget = rupeesToPaise(500);

  it('below budget', () => {
    expect(evaluateUserBudget(rupeesToPaise(499), budget)).toEqual({
      status: 'within_budget',
      totalPaise: 49900,
      budgetPaise: 50000,
      remainingPaise: 100,
      approvalRequired: false,
    });
  });

  it('exactly at budget is within budget', () => {
    expect(evaluateUserBudget(budget, budget)).toMatchObject({
      status: 'within_budget',
      remainingPaise: 0,
      approvalRequired: false,
    });
  });

  it('one paise above budget is over budget with the exact overage', () => {
    const result = evaluateUserBudget(budget + 1, budget);
    expect(result).toMatchObject({ status: 'over_budget', overByPaise: 1, approvalRequired: true });
    if (result.status !== 'over_budget') return;
    expect(result.violation.code).toBe(REASON_CODES.BUDGET_EXCEEDED);
    expect(result.violation.details).toEqual({
      totalPaise: 50001,
      budgetPaise: 50000,
      overByPaise: 1,
    });
    expect(result.violation.message).toBe('The total ₹500.01 is ₹0.01 over the budget of ₹500.');
  });

  it('no budget means nothing to compare; invalid inputs are reported', () => {
    expect(evaluateUserBudget(100000, null)).toEqual({
      status: 'no_budget',
      totalPaise: 100000,
      approvalRequired: false,
    });
    expect(evaluateUserBudget(100, 0)).toMatchObject({
      status: 'invalid',
      violation: { code: REASON_CODES.USER_BUDGET_INVALID },
    });
    expect(evaluateUserBudget(100, 99.5)).toMatchObject({ status: 'invalid' });
    expect(evaluateUserBudget(1.5, 100)).toMatchObject({
      status: 'invalid',
      violation: { code: REASON_CODES.ORDER_AMOUNT_INVALID },
    });
  });

  it('multiple items and quantities against a budget (intent #5 profile: Pune, budget ₹400)', () => {
    const result = evaluateOrderAmount({
      lines: [dishLine('D0001', 1), dishLine('D0004', 1)],
      budgetPaise: rupeesToPaise(400),
    });
    expect(result.ok && result.evaluation.budget).toMatchObject({
      status: 'over_budget',
      overByPaise: 22900,
    });
  });
});

describe('high-value approval threshold (hard rule, > ₹2,000)', () => {
  it('₹1,999.99 does not trigger', () => {
    expect(evaluateHighValueApproval(rupeesToPaise('1999.99')).approvalRequired).toBe(false);
  });

  it('exactly ₹2,000 does not trigger', () => {
    expect(evaluateHighValueApproval(200000)).toEqual({
      approvalRequired: false,
      totalPaise: 200000,
      thresholdPaise: 200000,
    });
  });

  it('₹2,000.01 triggers', () => {
    const result = evaluateHighValueApproval(rupeesToPaise('2000.01'));
    expect(result.approvalRequired).toBe(true);
    if (!result.approvalRequired) return;
    expect(result.violation.code).toBe(REASON_CODES.HIGH_VALUE_APPROVAL_REQUIRED);
    expect(result.violation.details).toEqual({ totalPaise: 200001, thresholdPaise: 200000 });
  });

  it('an invalid total fails closed (approval required)', () => {
    expect(evaluateHighValueApproval(Number.NaN).approvalRequired).toBe(true);
    expect(evaluateHighValueApproval(-1).approvalRequired).toBe(true);
  });

  it('quantity alone can push an order over the threshold (10 paneer biryanis, real prices)', () => {
    // D1278 Paneer Biryani ₹184 (cheapest in dataset): 10 x ₹184 = ₹1,840 -> under.
    const ten = evaluateOrderAmount({ lines: [dishLine('D1278', 10)] });
    if (!ten.ok) throw new Error('expected valid totals');
    expect(ten.evaluation.totals.totalPaise).toBe(184000);
    expect(ten.evaluation.highValue.approvalRequired).toBe(false);
    // D0682 ₹409: 5 -> ₹2,045 -> over.
    const five = evaluateOrderAmount({ lines: [dishLine('D0682', 5)] });
    expect(five.ok && five.evaluation.totals.totalPaise).toBe(204500);
    expect(five.ok && five.evaluation.highValue.approvalRequired).toBe(true);
  });

  it('budget warning and high-value approval are distinct and reported separately', () => {
    const onlyBudget = evaluateOrderAmount({ lines: [line('a', 60000)], budgetPaise: 50000 });
    expect(onlyBudget.ok && onlyBudget.evaluation.approvalsRequired).toEqual(['BUDGET_EXCEEDED']);

    const onlyHighValue = evaluateOrderAmount({ lines: [line('a', 250000)], budgetPaise: 300000 });
    expect(onlyHighValue.ok && onlyHighValue.evaluation.approvalsRequired).toEqual([
      'HIGH_VALUE_APPROVAL_REQUIRED',
    ]);

    const both = evaluateOrderAmount({ lines: [line('a', 250000)], budgetPaise: 50000 });
    expect(both.ok && both.evaluation.approvalsRequired).toEqual([
      'BUDGET_EXCEEDED',
      'HIGH_VALUE_APPROVAL_REQUIRED',
    ]);

    const neither = evaluateOrderAmount({ lines: [line('a', 20000)], budgetPaise: 50000 });
    expect(neither.ok && neither.evaluation.approvalsRequired).toEqual([]);

    // The delivery fee counts towards both limits.
    const feeTips = evaluateOrderAmount({ lines: [line('a', 199900)], deliveryFeePaise: 101 });
    expect(feeTips.ok && feeTips.evaluation.highValue.approvalRequired).toBe(true);
  });
});
