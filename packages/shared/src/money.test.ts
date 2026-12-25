import { describe, expect, it } from 'vitest';
import { assertPaise, formatInr, paiseToRupeeString, rupeesToPaise } from './index.js';

describe('money conversion (integer paise)', () => {
  it('converts integer dataset rupee prices exactly', () => {
    expect(rupeesToPaise(343)).toBe(34300);
    expect(rupeesToPaise(92)).toBe(9200);
    expect(rupeesToPaise(706)).toBe(70600);
    expect(rupeesToPaise(0)).toBe(0);
  });

  it('converts decimal rupee strings without floating-point error', () => {
    expect(rupeesToPaise('499.5')).toBe(49950);
    expect(rupeesToPaise('0.10')).toBe(10);
    expect(rupeesToPaise(0.29)).toBe(29); // 0.29 * 100 === 28.999999999999996 in floats
    expect(rupeesToPaise(1.15)).toBe(115); // 1.15 * 100 === 114.99999999999999 in floats
  });

  it('rejects invalid amounts', () => {
    for (const bad of [
      -1,
      '-1',
      1.234,
      '1.234',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '1e3',
      '',
      'abc',
    ]) {
      expect(() => rupeesToPaise(bad)).toThrow(RangeError);
    }
  });

  it('formats paise back to rupees', () => {
    expect(paiseToRupeeString(34350)).toBe('343.50');
    expect(paiseToRupeeString(5)).toBe('0.05');
    expect(formatInr(200000)).toBe('₹2,000');
    expect(formatInr(123456789)).toBe('₹12,34,567.89');
  });

  it('sums many line items exactly', () => {
    const lines = Array.from({ length: 1000 }, () => rupeesToPaise('0.1'));
    expect(lines.reduce((a, b) => a + b, 0)).toBe(10000);
  });

  it('asserts paise are non-negative safe integers', () => {
    expect(() => assertPaise(1.5)).toThrow(RangeError);
    expect(() => assertPaise(-1)).toThrow(RangeError);
    expect(assertPaise(0)).toBe(0);
  });
});
