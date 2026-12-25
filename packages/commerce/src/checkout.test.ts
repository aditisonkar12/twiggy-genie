import type { PrismaClient } from '@twiggy/database';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { CONFIRMATION_ID_PATTERN } from './crypto.js';
import {
  createUser,
  describeDb,
  expectError,
  expectOk,
  ist,
  makeService,
  testPrisma,
  withDishPrice,
} from './testing/fixtures.js';

const DOSA = 'D0001'; // R001 Bengaluru, veg, ₹343, prep 10
const RAVA_UPMA = 'D0003'; // R001 veg, [gluten, tree_nut]
const MEDU_VADA_R010 = 'D0226'; // R010 Hyderabad, 18:00-02:00, veg

describeDb('preview, approval and order placement', () => {
  let prisma: PrismaClient;
  let svc: ReturnType<typeof makeService>;
  let user: { id: string };
  const orders = (userId: string) => prisma.order.count({ where: { userId } });

  beforeAll(() => {
    prisma = testPrisma();
  });
  beforeEach(async () => {
    svc = makeService(prisma, { at: ist('12:00') });
    user = await createUser(prisma, { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'] });
  });
  afterAll(() => prisma?.$disconnect());

  async function previewWith(dishId: string, quantity: number, userId = user.id) {
    expectOk(await svc.service.addItem(userId, { dishId, quantity }));
    return expectOk(await svc.service.previewOrder(userId));
  }

  // --- Preview ---------------------------------------------------------------

  it('returns a complete preview and stores only a hash of the confirmation ID', async () => {
    const preview = await previewWith(DOSA, 2);
    expect(preview.confirmationId).toMatch(CONFIRMATION_ID_PATTERN);
    expect(preview).toMatchObject({
      restaurant: { id: 'R001', city: 'Bengaluru' },
      items: [
        {
          dishId: DOSA,
          quantity: 2,
          unitPricePaise: 34300,
          lineTotalPaise: 68600,
          priceChangedSinceAdded: false,
        },
      ],
      subtotalPaise: 68600,
      deliveryFeePaise: 0,
      totalPaise: 68600,
      totalRupees: '686.00',
      delivery: { kind: 'city_reference' },
      budget: { status: 'no_budget' },
      approvalsRequired: [],
      requiresHighValueApproval: false,
      warnings: [],
    });
    expect(preview.eta.prepMinutes).toBe(10);
    expect(preview.eta.totalMinutes).toBe(preview.eta.prepMinutes + preview.eta.travelMinutes);
    expect(preview.expiresAt).toBe(new Date(ist('12:00').getTime() + 300_000).toISOString());

    const rows = await prisma.orderConfirmation.findMany({ where: { userId: user.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.secretHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(rows)).not.toContain(preview.confirmationId);
    expect(JSON.stringify(preview)).not.toContain(rows[0]?.secretHash as string);
    expect(rows[0]).toMatchObject({
      totalSnapshotPaise: 68600,
      additionalApprovalRequired: false,
      consumedAt: null,
    });
  });

  it('rejects an empty cart', async () => {
    expectError(await svc.service.previewOrder(user.id), 'CART_EMPTY');
  });

  it('reports an over-budget order as a warning, not as the high-value rule', async () => {
    const budgeted = await createUser(prisma, { budgetPaise: 50000 });
    const preview = await previewWith(DOSA, 2, budgeted.id);
    expect(preview.budget).toMatchObject({
      status: 'over_budget',
      overByPaise: 18600,
      approvalRequired: true,
    });
    expect(preview.warnings.map((w) => w.code)).toEqual(['BUDGET_EXCEEDED']);
    expect(preview.approvalsRequired).toEqual(['BUDGET_EXCEEDED']);
    expect(preview.requiresHighValueApproval).toBe(false);
    // The budget is a soft limit: the user saw it and confirmed, so placement succeeds.
    expectOk(await svc.service.placeOrder(budgeted.id, { confirmationId: preview.confirmationId }));
  });

  it('exactly ₹2,000 does not need high-value approval', async () => {
    await withDishPrice(prisma, DOSA, 40000, async () => {
      const preview = await previewWith(DOSA, 5);
      expect(preview.totalPaise).toBe(200000);
      expect(preview.requiresHighValueApproval).toBe(false);
      expectOk(await svc.service.placeOrder(user.id, { confirmationId: preview.confirmationId }));
    });
  });

  it('₹2,000.01 requires a separately recorded approval before placement', async () => {
    await withDishPrice(prisma, DOSA, 200001, async () => {
      const preview = await previewWith(DOSA, 1);
      expect(preview).toMatchObject({
        totalPaise: 200001,
        requiresHighValueApproval: true,
        approvalsRequired: ['HIGH_VALUE_APPROVAL_REQUIRED'],
      });
      expect(
        await prisma.orderConfirmation.findFirst({
          where: { userId: user.id },
          select: { additionalApprovalGrantedAt: true },
        }),
      ).toEqual({
        additionalApprovalGrantedAt: null,
      });
      expectError(
        await svc.service.placeOrder(user.id, { confirmationId: preview.confirmationId }),
        'HIGH_VALUE_APPROVAL_REQUIRED',
      );
      expect(await orders(user.id)).toBe(0);
      expectOk(
        await svc.service.approveHighValueOrder(user.id, {
          confirmationId: preview.confirmationId,
        }),
      );
      const order = expectOk(
        await svc.service.placeOrder(user.id, { confirmationId: preview.confirmationId }),
      );
      expect(order.totalPaise).toBe(200001);
    });
  });

  it('quantity alone can cross ₹2,000 (6 x ₹343 = ₹2,058)', async () => {
    const preview = await previewWith(DOSA, 6);
    expect(preview).toMatchObject({ totalPaise: 205800, requiresHighValueApproval: true });
  });

  it('rejects a restaurant that has closed or is outside its hours', async () => {
    expectOk(await svc.service.addItem(user.id, { dishId: DOSA }));
    svc.clock.set(ist('23:30'));
    expectError(await svc.service.previewOrder(user.id), 'RESTAURANT_NOT_OPEN_NOW');
    svc.clock.set(ist('12:00'));
    await prisma.restaurant.update({ where: { id: 'R001' }, data: { isOpen: false } });
    try {
      expectError(await svc.service.previewOrder(user.id), 'RESTAURANT_CLOSED');
    } finally {
      await prisma.restaurant.update({ where: { id: 'R001' }, data: { isOpen: true } });
    }
  });

  it('handles overnight opening hours (R010, 18:00-02:00 IST)', async () => {
    const hyd = await createUser(prisma, { city: 'Hyderabad', diet: 'veg', allergens: [] });
    svc.clock.set(ist('19:00'));
    expectOk(await svc.service.addItem(hyd.id, { dishId: MEDU_VADA_R010 }));
    svc.clock.set(ist('01:30', '2026-12-26'));
    const preview = expectOk(await svc.service.previewOrder(hyd.id));
    expect(preview.restaurant.id).toBe('R010');
    svc.clock.set(ist('10:00', '2026-12-26'));
    expectError(await svc.service.previewOrder(hyd.id), 'RESTAURANT_NOT_OPEN_NOW');
  });

  // --- Confirmation validity ------------------------------------------------

  it('rejects missing, malformed and unknown confirmation IDs', async () => {
    expectError(
      await svc.service.placeOrder(user.id, { confirmationId: undefined }),
      'CONFIRMATION_REQUIRED',
    );
    expectError(
      await svc.service.placeOrder(user.id, { confirmationId: '' }),
      'CONFIRMATION_REQUIRED',
    );
    expectError(
      await svc.service.placeOrder(user.id, { confirmationId: 'yes' }),
      'CONFIRMATION_INVALID',
    );
    expectError(
      await svc.service.placeOrder(user.id, { confirmationId: `tgc_${'A'.repeat(43)}` }),
      'CONFIRMATION_INVALID',
    );
  });

  it('expires confirmations after the TTL (boundary: exactly at expiry is expired)', async () => {
    const preview = await previewWith(DOSA, 1);
    svc.clock.advanceSeconds(300);
    expectError(
      await svc.service.placeOrder(user.id, { confirmationId: preview.confirmationId }),
      'CONFIRMATION_EXPIRED',
    );
    svc.clock.advanceSeconds(-1);
    expectOk(await svc.service.placeOrder(user.id, { confirmationId: preview.confirmationId }));
  });

  it('detects a cart change after preview', async () => {
    const preview = await previewWith(DOSA, 1);
    expectOk(await svc.service.addItem(user.id, { dishId: DOSA, quantity: 1 }));
    const error = expectError(
      await svc.service.placeOrder(user.id, { confirmationId: preview.confirmationId }),
      'CART_CHANGED',
    );
    expect(error.details).toMatchObject({ changes: ['cart'], invalidated: true });
  });

  it('detects an address change after preview', async () => {
    const preview = await previewWith(DOSA, 1);
    await prisma.address.create({
      data: {
        userId: user.id,
        label: 'Home',
        addressText: 'Indiranagar',
        latitude: 12.9719,
        longitude: 77.6412,
        isDefault: true,
      },
    });
    const error = expectError(
      await svc.service.placeOrder(user.id, { confirmationId: preview.confirmationId }),
      'ADDRESS_CHANGED',
    );
    expect(error.details).toMatchObject({ changes: ['delivery'] });
    // A fresh preview uses the saved address.
    expect(expectOk(await svc.service.previewOrder(user.id)).delivery).toMatchObject({
      kind: 'saved_address',
      label: 'Home',
    });
  });

  it('detects a price change after preview', async () => {
    const preview = await previewWith(DOSA, 1);
    await withDishPrice(prisma, DOSA, 34400, async () => {
      const error = expectError(
        await svc.service.placeOrder(user.id, { confirmationId: preview.confirmationId }),
        'PRICE_CHANGED',
      );
      expect(error.details).toMatchObject({ changes: ['prices'] });
    });
  });

  it('detects a restriction change after preview, and the new restriction is enforced', async () => {
    const preview = await previewWith(RAVA_UPMA, 1);
    await prisma.user.update({
      where: { id: user.id },
      data: { allergens: ['peanut', 'tree_nut'] },
    });
    expectError(
      await svc.service.placeOrder(user.id, { confirmationId: preview.confirmationId }),
      'RESTRICTIONS_CHANGED',
    );
    expectError(await svc.service.previewOrder(user.id), 'ALLERGEN_CONFLICT');
  });

  it('only the latest preview is valid', async () => {
    const first = await previewWith(DOSA, 1);
    const second = expectOk(await svc.service.previewOrder(user.id));
    expectError(
      await svc.service.placeOrder(user.id, { confirmationId: first.confirmationId }),
      'CONFIRMATION_INVALIDATED',
    );
    expectOk(await svc.service.placeOrder(user.id, { confirmationId: second.confirmationId }));
  });

  it('a confirmation cannot be used by another user', async () => {
    const preview = await previewWith(DOSA, 1);
    const mallory = await createUser(prisma);
    expectOk(await svc.service.addItem(mallory.id, { dishId: DOSA, quantity: 1 }));
    expectError(
      await svc.service.placeOrder(mallory.id, { confirmationId: preview.confirmationId }),
      'CONFIRMATION_INVALID',
    );
    expectError(
      await svc.service.approveHighValueOrder(mallory.id, {
        confirmationId: preview.confirmationId,
      }),
      'CONFIRMATION_INVALID',
    );
    expect(await orders(mallory.id)).toBe(0);
    expectOk(await svc.service.placeOrder(user.id, { confirmationId: preview.confirmationId }));
  });

  // --- High-value approval --------------------------------------------------

  it('records approval for the right user and confirmation only', async () => {
    const preview = await previewWith(DOSA, 6);
    const approval = expectOk(
      await svc.service.approveHighValueOrder(user.id, { confirmationId: preview.confirmationId }),
    );
    expect(approval).toMatchObject({ approved: true, totalPaise: 205800 });
    const row = await prisma.orderConfirmation.findFirstOrThrow({
      where: { userId: user.id, consumedAt: null, invalidatedAt: null },
    });
    expect(row.additionalApprovalGrantedAt?.toISOString()).toBe(ist('12:00').toISOString());
    // Approving again is idempotent.
    expectOk(
      await svc.service.approveHighValueOrder(user.id, { confirmationId: preview.confirmationId }),
    );
  });

  it('approval cannot be reused for another confirmation', async () => {
    const first = await previewWith(DOSA, 6);
    expectOk(
      await svc.service.approveHighValueOrder(user.id, { confirmationId: first.confirmationId }),
    );
    expectOk(await svc.service.setItemQuantity(user.id, { dishId: DOSA, quantity: 7 }));
    const second = expectOk(await svc.service.previewOrder(user.id));
    expectError(
      await svc.service.placeOrder(user.id, { confirmationId: second.confirmationId }),
      'HIGH_VALUE_APPROVAL_REQUIRED',
    );
    expectError(
      await svc.service.placeOrder(user.id, { confirmationId: first.confirmationId }),
      'CART_CHANGED',
    );
    expectError(
      await svc.service.approveHighValueOrder(user.id, { confirmationId: first.confirmationId }),
      'CART_CHANGED',
    );
    expect(await orders(user.id)).toBe(0);
  });

  it('approval is refused when not required', async () => {
    const preview = await previewWith(DOSA, 1);
    expectError(
      await svc.service.approveHighValueOrder(user.id, { confirmationId: preview.confirmationId }),
      'APPROVAL_NOT_REQUIRED',
    );
  });

  it('approval does not bypass any other guardrail', async () => {
    const long = makeService(prisma, {
      at: ist('22:30'),
      config: { confirmationTtlSeconds: 3600 },
    });
    expectOk(await long.service.addItem(user.id, { dishId: DOSA, quantity: 6 }));
    const preview = expectOk(await long.service.previewOrder(user.id));
    expectOk(
      await long.service.approveHighValueOrder(user.id, { confirmationId: preview.confirmationId }),
    );
    long.clock.set(ist('23:05'));
    expectError(
      await long.service.placeOrder(user.id, { confirmationId: preview.confirmationId }),
      'RESTAURANT_NOT_OPEN_NOW',
    );
    expect(await orders(user.id)).toBe(0);
  });

  // --- Placement ------------------------------------------------------------

  it('creates the order atomically from server values, consumes the confirmation, then clears the cart', async () => {
    const preview = await previewWith(DOSA, 2);
    const cartBefore = await prisma.cart.findUniqueOrThrow({ where: { userId: user.id } });
    const order = expectOk(
      await svc.service.placeOrder(user.id, { confirmationId: preview.confirmationId }),
    );
    expect(order).toMatchObject({
      status: 'PLACED',
      replayed: false,
      restaurant: { id: 'R001' },
      items: [{ dishId: DOSA, quantity: 2, unitPricePaise: 34300, lineTotalPaise: 68600 }],
      subtotalPaise: 68600,
      totalPaise: 68600,
      cancellable: true,
      history: [{ status: 'PLACED', simulated: false }],
    });
    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: order.orderId },
      include: { items: true, statusEvents: true, confirmation: true },
    });
    expect(stored).toMatchObject({
      userId: user.id,
      subtotalPaise: 68600,
      deliveryFeePaise: 0,
      totalPaise: 68600,
    });
    expect(stored.items[0]).toMatchObject({
      dishNameSnapshot: 'Mysore Masala Dosa',
      unitPriceSnapshotPaise: 34300,
    });
    expect(stored.statusEvents).toHaveLength(1);
    expect(stored.confirmation?.consumedAt).not.toBeNull();
    const cartAfter = await prisma.cart.findUniqueOrThrow({
      where: { userId: user.id },
      include: { items: true },
    });
    expect(cartAfter).toMatchObject({
      items: [],
      restaurantId: null,
      version: cartBefore.version + 1,
    });
  });

  it('rejects a duplicate placement with the same confirmation', async () => {
    const preview = await previewWith(DOSA, 1);
    expectOk(await svc.service.placeOrder(user.id, { confirmationId: preview.confirmationId }));
    expectError(
      await svc.service.placeOrder(user.id, { confirmationId: preview.confirmationId }),
      'CONFIRMATION_CONSUMED',
    );
    expect(await orders(user.id)).toBe(1);
  });

  it('idempotency keys return the same order on retry and reject reuse for another request', async () => {
    const preview = await previewWith(DOSA, 1);
    const first = expectOk(
      await svc.service.placeOrder(user.id, {
        confirmationId: preview.confirmationId,
        idempotencyKey: 'retry-key-0001',
      }),
    );
    const retry = expectOk(
      await svc.service.placeOrder(user.id, {
        confirmationId: preview.confirmationId,
        idempotencyKey: 'retry-key-0001',
      }),
    );
    expect(retry).toMatchObject({ orderId: first.orderId, replayed: true });
    expect(await orders(user.id)).toBe(1);

    const next = await previewWith(DOSA, 1);
    expectError(
      await svc.service.placeOrder(user.id, {
        confirmationId: next.confirmationId,
        idempotencyKey: 'retry-key-0001',
      }),
      'IDEMPOTENCY_KEY_REUSED',
    );
    expectError(
      await svc.service.placeOrder(user.id, {
        confirmationId: next.confirmationId,
        idempotencyKey: 'short',
      }),
      'VALIDATION_ERROR',
    );
  });

  it('concurrent placements with one confirmation create exactly one order', async () => {
    const preview = await previewWith(DOSA, 1);
    const results = await Promise.all(
      [1, 2, 3].map(() =>
        svc.service.placeOrder(user.id, { confirmationId: preview.confirmationId }),
      ),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    for (const r of results.filter((x) => !x.ok))
      expect(r.ok ? '' : r.error.code).toBe('CONFIRMATION_CONSUMED');
    expect(await orders(user.id)).toBe(1);
  });

  it('concurrent retries with the same idempotency key return the same single order', async () => {
    const preview = await previewWith(DOSA, 1);
    const results = await Promise.all(
      [1, 2].map(() =>
        svc.service.placeOrder(user.id, {
          confirmationId: preview.confirmationId,
          idempotencyKey: 'same-key-12345',
        }),
      ),
    );
    const ids = results.map((r) => expectOk(r).orderId);
    expect(new Set(ids).size).toBe(1);
    expect(await orders(user.id)).toBe(1);
  });

  it('a failed placement leaves no order and an untouched cart and confirmation', async () => {
    const preview = await previewWith(DOSA, 2);
    const cartBefore = await prisma.cart.findUniqueOrThrow({
      where: { userId: user.id },
      include: { items: true },
    });
    svc.clock.advanceSeconds(301);
    expectError(
      await svc.service.placeOrder(user.id, { confirmationId: preview.confirmationId }),
      'CONFIRMATION_EXPIRED',
    );
    expect(await orders(user.id)).toBe(0);
    const cartAfter = await prisma.cart.findUniqueOrThrow({
      where: { userId: user.id },
      include: { items: true },
    });
    expect(cartAfter.version).toBe(cartBefore.version);
    expect(cartAfter.items.map((i) => [i.dishId, i.quantity])).toEqual([[DOSA, 2]]);
    const conf = await prisma.orderConfirmation.findFirstOrThrow({ where: { userId: user.id } });
    expect(conf.consumedAt).toBeNull();
  });
});
