import type { OrderStatus, PrismaClient } from '@twiggy/database';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createUser,
  describeDb,
  expectError,
  expectOk,
  ist,
  makeService,
  testPrisma,
} from './testing/fixtures.js';

describeDb('order lifecycle, cancellation and simulator', () => {
  let prisma: PrismaClient;
  let svc: ReturnType<typeof makeService>;
  let owner: { id: string };

  beforeAll(async () => {
    prisma = testPrisma();
    svc = makeService(prisma, { at: ist('12:00'), config: { orderStatusStepSeconds: 60 } });
    owner = await createUser(prisma);
  });
  afterAll(() => prisma?.$disconnect());

  async function placeOrder(userId = owner.id) {
    expectOk(await svc.service.addItem(userId, { dishId: 'D0001', quantity: 1 }));
    const preview = expectOk(await svc.service.previewOrder(userId));
    return expectOk(
      await svc.service.placeOrder(userId, { confirmationId: preview.confirmationId }),
    );
  }

  it('simulator advances through every valid state, recording each event, then stops', async () => {
    const order = await placeOrder();
    const seen: OrderStatus[] = [order.status];
    for (let i = 0; i < 4; i++)
      seen.push(expectOk(await svc.service.simulator.advanceOrder(order.orderId)).status);
    expect(seen).toEqual(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    expectError(
      await svc.service.simulator.advanceOrder(order.orderId),
      'INVALID_STATUS_TRANSITION',
    );

    const tracked = expectOk(await svc.service.trackOrder(owner.id, order.orderId));
    expect(tracked).toMatchObject({ status: 'DELIVERED', isTerminal: true, cancellable: false });
    expect(tracked.history.map((h) => [h.status, h.simulated])).toEqual([
      ['PLACED', false],
      ['ACCEPTED', true],
      ['PREPARING', true],
      ['OUT_FOR_DELIVERY', true],
      ['DELIVERED', true],
    ]);
    expect(tracked.history.slice(1).every((h) => h.note?.startsWith('[simulated]'))).toBe(true);
    expect(await prisma.orderStatusEvent.count({ where: { orderId: order.orderId } })).toBe(5);
  });

  it('rejects skipping states, going backwards and leaving terminal states', async () => {
    const order = await placeOrder();
    const t = svc.service.simulator.transitionOrder;
    expectError(await t(order.orderId, 'PREPARING'), 'INVALID_STATUS_TRANSITION');
    expectError(await t(order.orderId, 'DELIVERED'), 'INVALID_STATUS_TRANSITION');
    expectError(await t(order.orderId, 'PLACED'), 'INVALID_STATUS_TRANSITION');
    expectOk(await t(order.orderId, 'ACCEPTED'));
    expectError(await t(order.orderId, 'PLACED'), 'INVALID_STATUS_TRANSITION');
    expectError(await t(order.orderId, 'OUT_FOR_DELIVERY'), 'INVALID_STATUS_TRANSITION');
    for (const s of ['PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const)
      expectOk(await t(order.orderId, s));
    for (const s of ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const) {
      expectError(await t(order.orderId, s), 'INVALID_STATUS_TRANSITION');
    }
    // Failed transitions record nothing.
    expect(await prisma.orderStatusEvent.count({ where: { orderId: order.orderId } })).toBe(5);
  });

  it('allows cancellation only in PLACED and ACCEPTED', async () => {
    const placed = await placeOrder();
    const cancelled = expectOk(
      await svc.service.cancelOrder(owner.id, placed.orderId, { reason: 'changed my mind' }),
    );
    expect(cancelled).toMatchObject({ status: 'CANCELLED', isTerminal: true, cancellable: false });
    expect(cancelled.history.at(-1)).toMatchObject({
      status: 'CANCELLED',
      note: 'Cancelled by customer: changed my mind',
      simulated: false,
    });

    const accepted = await placeOrder();
    expectOk(await svc.service.simulator.advanceOrder(accepted.orderId));
    expectOk(await svc.service.cancelOrder(owner.id, accepted.orderId));

    for (const steps of [2, 3, 4]) {
      const order = await placeOrder();
      for (let i = 0; i < steps; i++)
        expectOk(await svc.service.simulator.advanceOrder(order.orderId));
      const error = expectError(
        await svc.service.cancelOrder(owner.id, order.orderId),
        'ORDER_NOT_CANCELLABLE',
      );
      expect(error.details).toMatchObject({ cancellableStatuses: ['PLACED', 'ACCEPTED'] });
    }
  });

  it('a cancelled order cannot be cancelled again or advanced', async () => {
    const order = await placeOrder();
    expectOk(await svc.service.cancelOrder(owner.id, order.orderId));
    expectError(await svc.service.cancelOrder(owner.id, order.orderId), 'ORDER_NOT_CANCELLABLE');
    expectError(
      await svc.service.simulator.advanceOrder(order.orderId),
      'INVALID_STATUS_TRANSITION',
    );
    expectError(
      await svc.service.simulator.transitionOrder(order.orderId, 'ACCEPTED'),
      'INVALID_STATUS_TRANSITION',
    );
    expect((await svc.service.simulator.syncOrderToTime(order.orderId, ist('18:00'))).ok).toBe(
      true,
    );
    expect(expectOk(await svc.service.trackOrder(owner.id, order.orderId)).status).toBe(
      'CANCELLED',
    );
  });

  it('other users cannot track or cancel an order', async () => {
    const order = await placeOrder();
    const other = await createUser(prisma);
    expectError(await svc.service.trackOrder(other.id, order.orderId), 'ORDER_NOT_FOUND');
    expectError(await svc.service.cancelOrder(other.id, order.orderId), 'ORDER_NOT_FOUND');
    expect(expectOk(await svc.service.trackOrder(owner.id, order.orderId)).status).toBe('PLACED');
    expectError(await svc.service.trackOrder(owner.id, 'not-a-uuid'), 'ORDER_NOT_FOUND');
    expectError(
      await svc.service.trackOrder(owner.id, '00000000-0000-7000-8000-000000000000'),
      'ORDER_NOT_FOUND',
    );
    expect(expectOk(await svc.service.listOrders(other.id))).toEqual([]);
  });

  it('time-based simulation is deterministic and idempotent', async () => {
    const order = await placeOrder();
    const placedAt = new Date(order.placedAt).getTime();
    const at150s = new Date(placedAt + 150_000);
    const synced = expectOk(await svc.service.simulator.syncOrderToTime(order.orderId, at150s));
    expect(synced.status).toBe('PREPARING');
    expect(
      synced.history.map((h) => [h.status, new Date(h.occurredAt).getTime() - placedAt]),
    ).toEqual([
      ['PLACED', 0],
      ['ACCEPTED', 60_000],
      ['PREPARING', 120_000],
    ]);
    expect(
      expectOk(await svc.service.simulator.syncOrderToTime(order.orderId, at150s)).history,
    ).toHaveLength(3);
    const done = expectOk(
      await svc.service.simulator.syncOrderToTime(order.orderId, new Date(placedAt + 3_600_000)),
    );
    expect(done.status).toBe('DELIVERED');
    expect(done.history).toHaveLength(5);
  });

  it("'on_read' simulation advances the order when it is tracked", async () => {
    const onRead = makeService(prisma, {
      at: ist('12:00'),
      config: { lifecycleSimulation: 'on_read', orderStatusStepSeconds: 60 },
    });
    const user = await createUser(prisma);
    expectOk(await onRead.service.addItem(user.id, { dishId: 'D0001' }));
    const preview = expectOk(await onRead.service.previewOrder(user.id));
    const order = expectOk(
      await onRead.service.placeOrder(user.id, { confirmationId: preview.confirmationId }),
    );
    expect(expectOk(await onRead.service.trackOrder(user.id, order.orderId)).status).toBe('PLACED');
    onRead.clock.advanceSeconds(185);
    expect(expectOk(await onRead.service.trackOrder(user.id, order.orderId)).status).toBe(
      'OUT_FOR_DELIVERY',
    );
  });

  it("lists only the user's own orders, newest first", async () => {
    const user = await createUser(prisma);
    const first = await placeOrder(user.id);
    svc.clock.advanceSeconds(1);
    const second = await placeOrder(user.id);
    const list = expectOk(await svc.service.listOrders(user.id));
    expect(list.map((o) => o.orderId)).toEqual([second.orderId, first.orderId]);
  });
});
