import { describe, expect, it } from 'vitest';
import type { CartView } from '../types';
import { newerCart } from './reconcile';

const cart = (cartId: string, version: number) => ({ cartId, version }) as CartView;

describe('newerCart', () => {
  it('never lets an older response overwrite a newer cart', () => {
    expect(newerCart(cart('a', 5), cart('a', 4)).version).toBe(5);
    expect(newerCart(cart('a', 5), cart('a', 6)).version).toBe(6);
    expect(newerCart(cart('a', 5), cart('a', 5)).version).toBe(5);
  });
  it('accepts any version for a different cart and when nothing is loaded yet', () => {
    expect(newerCart(cart('a', 9), cart('b', 1)).cartId).toBe('b');
    expect(newerCart(null, cart('a', 1)).cartId).toBe('a');
  });
});
