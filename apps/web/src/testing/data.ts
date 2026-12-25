import type { CartView, OrderSummary, PreviewResult, Profile } from '@/lib/types';

/*
 * Response bodies for isolated component tests, in the exact shapes the API
 * returns (values taken from the dataset: D0001 Mysore Masala Dosa ₹343 at
 * R001 Chaat Hub 1, Bengaluru). Used only with the fetch mock; the e2e suite
 * uses the real backend.
 */

export const PROFILE: Profile = {
  email: 'asha@example.com',
  name: 'Asha',
  city: 'Bengaluru',
  diet: 'veg',
  allergens: ['peanut'],
  budgetPaise: 50000,
  budgetRupees: '500.00',
  accountType: 'registered',
  createdAt: '2026-12-25T06:00:00.000Z',
};

const rupees = (paise: number) => (paise / 100).toFixed(2);

export function cartView(
  lines: { itemId: string; dishId: string; name: string; quantity: number; pricePaise: number }[],
  version = 1,
): CartView {
  const subtotal = lines.reduce((n, l) => n + l.quantity * l.pricePaise, 0);
  return {
    cartId: 'cart-1',
    version,
    restaurant: lines.length
      ? {
          id: 'R001',
          name: 'Chaat Hub 1',
          city: 'Bengaluru',
          isOpen: true,
          orderable: true,
          availability: {
            status: 'open',
            acceptingOrders: true,
            localTime: '12:00',
            timeZone: 'Asia/Kolkata',
          },
        }
      : null,
    items: lines.map((l) => ({
      itemId: l.itemId,
      dishId: l.dishId,
      name: l.name,
      restaurantId: 'R001',
      quantity: l.quantity,
      vegType: 'veg',
      jainFriendly: false,
      allergens: [],
      unitPricePaise: l.pricePaise,
      unitPriceRupees: rupees(l.pricePaise),
      snapshotUnitPricePaise: l.pricePaise,
      priceChanged: false,
      lineTotalPaise: l.pricePaise * l.quantity,
      lineTotalRupees: rupees(l.pricePaise * l.quantity),
      eligible: true,
      issues: [],
    })),
    itemCount: lines.length,
    subtotalPaise: subtotal,
    deliveryFeePaise: 0,
    totalPaise: subtotal,
    subtotalRupees: rupees(subtotal),
    deliveryFeeRupees: '0.00',
    totalRupees: rupees(subtotal),
    budget: { status: 'no_budget', totalPaise: subtotal, approvalRequired: false },
    highValue: { approvalRequired: false, totalPaise: subtotal, thresholdPaise: 200000 },
    valid: lines.length > 0,
    issues: [],
  } as unknown as CartView;
}

export function preview(
  confirmationId: string,
  quantity: number,
  pricePaise = 34300,
): PreviewResult {
  const total = quantity * pricePaise;
  return {
    confirmationId,
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    restaurant: { id: 'R001', name: 'Chaat Hub 1', city: 'Bengaluru' },
    items: [
      {
        dishId: 'D0001',
        name: 'Mysore Masala Dosa',
        quantity,
        unitPricePaise: pricePaise,
        unitPriceRupees: rupees(pricePaise),
        lineTotalPaise: total,
        lineTotalRupees: rupees(total),
        priceChangedSinceAdded: false,
      },
    ],
    subtotalPaise: total,
    deliveryFeePaise: 0,
    totalPaise: total,
    subtotalRupees: rupees(total),
    deliveryFeeRupees: '0.00',
    totalRupees: rupees(total),
    delivery: { kind: 'saved_address', label: 'Home', addressText: '12 MG Road' },
    eta: { prepMinutes: 10, travelMinutes: 20, totalMinutes: 30, distanceKm: 4 },
    budget: { status: 'no_budget', totalPaise: total, approvalRequired: false },
    highValue: { approvalRequired: total > 200000, totalPaise: total, thresholdPaise: 200000 },
    approvalsRequired: total > 200000 ? ['HIGH_VALUE_APPROVAL_REQUIRED'] : [],
    requiresHighValueApproval: total > 200000,
    warnings: [],
  } as unknown as PreviewResult;
}

export function order(status: string, cancellable: boolean): OrderSummary {
  return {
    orderId: '11111111-2222-4333-8444-555555555555',
    status,
    isTerminal: status === 'DELIVERED' || status === 'CANCELLED',
    cancellable,
    restaurant: { id: 'R001', name: 'Chaat Hub 1', city: 'Bengaluru' },
    items: [
      {
        dishId: 'D0001',
        name: 'Mysore Masala Dosa',
        quantity: 2,
        unitPricePaise: 34300,
        unitPriceRupees: '343.00',
        lineTotalPaise: 68600,
        lineTotalRupees: '686.00',
      },
    ],
    subtotalPaise: 68600,
    deliveryFeePaise: 0,
    totalPaise: 68600,
    subtotalRupees: '686.00',
    deliveryFeeRupees: '0.00',
    totalRupees: '686.00',
    delivery: { kind: 'saved_address', label: 'Home', addressText: '12 MG Road' },
    eta: { prepMinutes: 10, travelMinutes: 20, totalMinutes: 30, distanceKm: 4 },
    placedAt: '2026-12-25T06:30:00.000Z',
    history: [
      { status: 'PLACED', note: null, occurredAt: '2026-12-25T06:30:00.000Z', simulated: false },
      ...(status === 'CANCELLED'
        ? [
            {
              status: 'CANCELLED',
              note: 'Changed my mind',
              occurredAt: '2026-12-25T06:35:00.000Z',
              simulated: false,
            },
          ]
        : []),
    ],
  } as unknown as OrderSummary;
}
