/**
 * Money convention
 * ----------------
 * All amounts are stored and computed as integer PAISE (1 rupee = 100 paise).
 * Dataset prices are integer rupees and become `price * 100` paise on seed.
 * Conversions here use integer and string arithmetic only, never floating-point
 * multiplication or division, so no rounding error can enter a total.
 */

import { HIGH_VALUE_APPROVAL_THRESHOLD_INR } from './contract.js';

export const PAISE_PER_RUPEE = 100;

/** ₹2,000 in paise. Orders strictly greater than this need additional approval. */
export const HIGH_VALUE_APPROVAL_THRESHOLD_PAISE =
  HIGH_VALUE_APPROVAL_THRESHOLD_INR * PAISE_PER_RUPEE;

const RUPEE_AMOUNT = /^(\d+)(?:\.(\d{1,2}))?$/;

/** Throws unless `value` is a non-negative safe integer number of paise. */
export function assertPaise(value: number, label = 'amount'): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer number of paise`);
  }
  return value;
}

/**
 * Converts a rupee amount (e.g. 343, "343", "499.5", "499.50") to paise.
 * Accepts at most two decimal places; rejects negatives, exponents and NaN.
 */
export function rupeesToPaise(rupees: number | string): number {
  const text = typeof rupees === 'number' ? numberToPlainString(rupees) : rupees.trim();
  const match = RUPEE_AMOUNT.exec(text);
  if (!match) {
    throw new RangeError(
      `Invalid rupee amount: expected a non-negative value with at most 2 decimals`,
    );
  }
  const whole = Number(match[1]);
  const fraction = Number((match[2] ?? '').padEnd(2, '0'));
  return assertPaise(whole * PAISE_PER_RUPEE + fraction, 'rupee amount');
}

/** Formats paise as a plain decimal rupee string, e.g. 34350 -> "343.50". */
export function paiseToRupeeString(paise: number): string {
  assertPaise(paise);
  const whole = Math.trunc(paise / PAISE_PER_RUPEE);
  const fraction = paise % PAISE_PER_RUPEE;
  return `${whole}.${String(fraction).padStart(2, '0')}`;
}

/** Formats paise for display with Indian digit grouping: 123456700 -> "₹12,34,567". */
export function formatInr(paise: number): string {
  assertPaise(paise);
  const whole = Math.trunc(paise / PAISE_PER_RUPEE);
  const fraction = paise % PAISE_PER_RUPEE;
  const grouped = new Intl.NumberFormat('en-IN').format(whole);
  return fraction === 0 ? `₹${grouped}` : `₹${grouped}.${String(fraction).padStart(2, '0')}`;
}

function numberToPlainString(value: number): string {
  if (!Number.isFinite(value)) return 'NaN';
  // Integers are exact; for fractional input, String() yields the shortest
  // round-trip representation (e.g. 499.5 -> "499.5"), which the regex validates.
  return String(value);
}
