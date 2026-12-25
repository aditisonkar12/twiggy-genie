import type { OrderStatus } from '@twiggy/database';
import { describe, expect, it } from 'vitest';
import { commerceConfigFromEnv, createCommerceConfig } from './config.js';
import {
  CONFIRMATION_ID_PATTERN,
  canonicalJson,
  changedSnapshotComponents,
  encodeSnapshot,
  generateConfirmationId,
  hashConfirmationId,
} from './crypto.js';
import { CITY_REFERENCE_POINTS, estimateEta, haversineKm, TRAVEL_MODEL } from './geo.js';
import {
  CANCELLABLE_STATUSES,
  canTransition,
  nextStatus,
  ORDER_LIFECYCLE,
  TERMINAL_STATUSES,
} from './orders.js';

const ALL: OrderStatus[] = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'CANCELLED',
];

describe('order lifecycle rules', () => {
  it('allows exactly the forward step and permitted cancellations (all 36 pairs)', () => {
    const allowed = new Set([
      'PLACED>ACCEPTED',
      'ACCEPTED>PREPARING',
      'PREPARING>OUT_FOR_DELIVERY',
      'OUT_FOR_DELIVERY>DELIVERED',
      'PLACED>CANCELLED',
      'ACCEPTED>CANCELLED',
    ]);
    for (const from of ALL) {
      for (const to of ALL) {
        expect(canTransition(from, to), `${from} -> ${to}`).toBe(allowed.has(`${from}>${to}`));
      }
    }
  });

  it('documents the lifecycle, cancellable and terminal states', () => {
    expect(ORDER_LIFECYCLE).toEqual([
      'PLACED',
      'ACCEPTED',
      'PREPARING',
      'OUT_FOR_DELIVERY',
      'DELIVERED',
    ]);
    expect(CANCELLABLE_STATUSES).toEqual(['PLACED', 'ACCEPTED']);
    expect(TERMINAL_STATUSES).toEqual(['DELIVERED', 'CANCELLED']);
    expect(nextStatus('DELIVERED')).toBeNull();
    expect(nextStatus('CANCELLED')).toBeNull();
  });
});

describe('ETA model', () => {
  it('uses haversine distance, road factor and speed, rounded up to whole minutes', () => {
    const a = { latitude: 12.9716, longitude: 77.5946 };
    const b = { latitude: 13.04221, longitude: 77.61355 }; // R001
    const km = haversineKm(a, b);
    expect(km).toBeGreaterThan(7.8);
    expect(km).toBeLessThan(8.2);
    const eta = estimateEta(10, b, a);
    const expectedTravel = Math.ceil(
      ((km * TRAVEL_MODEL.roadDistanceFactor) / TRAVEL_MODEL.averageSpeedKmph) * 60,
    );
    expect(eta).toEqual({
      prepMinutes: 10,
      travelMinutes: expectedTravel,
      totalMinutes: 10 + expectedTravel,
      distanceKm: Math.round(km * 100) / 100,
    });
    expect(haversineKm(a, a)).toBe(0);
    expect(estimateEta(7, a, a)).toMatchObject({ travelMinutes: 0, totalMinutes: 7 });
  });

  it('has a reference point for each of the six cities', () => {
    expect(Object.keys(CITY_REFERENCE_POINTS).sort()).toEqual([
      'Bengaluru',
      'Chennai',
      'Delhi',
      'Hyderabad',
      'Mumbai',
      'Pune',
    ]);
  });
});

describe('confirmation IDs and snapshots', () => {
  const secret = 'unit-test-secret-not-real-0123456789abcdef';

  it('generates unpredictable 256-bit IDs and stores only a keyed hash', () => {
    const ids = new Set(Array.from({ length: 200 }, generateConfirmationId));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(CONFIRMATION_ID_PATTERN);
    const [id] = [...ids] as [string];
    const hash = hashConfirmationId(secret, id);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(id.slice(4));
    expect(hashConfirmationId('another-secret-not-real-0123456789abcdef', id)).not.toBe(hash);
  });

  it('canonical JSON is independent of key order', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(
      canonicalJson({ a: { c: 3, d: 2 }, b: 1 }),
    );
  });

  it('reports exactly which snapshot component changed', () => {
    const base = {
      cart: { v: 1 },
      prices: { p: 100 },
      delivery: { lat: 1 },
      restrictions: { diet: 'veg' },
    };
    const stored = encodeSnapshot(base);
    expect(changedSnapshotComponents(stored, encodeSnapshot(base))).toEqual([]);
    expect(
      changedSnapshotComponents(stored, encodeSnapshot({ ...base, prices: { p: 101 } })),
    ).toEqual(['prices']);
    expect(
      changedSnapshotComponents(
        stored,
        encodeSnapshot({ ...base, cart: { v: 2 }, delivery: { lat: 2 } }),
      ),
    ).toEqual(['cart', 'delivery']);
    expect(changedSnapshotComponents('garbage', stored)).toEqual([
      'cart',
      'prices',
      'delivery',
      'restrictions',
    ]);
  });
});

describe('configuration', () => {
  it('defaults: zero delivery fee, IST, opening hours enforced, 300 s confirmations', () => {
    expect(createCommerceConfig({ authSecret: 'x'.repeat(32) })).toEqual({
      authSecret: 'x'.repeat(32),
      timeZone: 'Asia/Kolkata',
      enforceOpeningHours: true,
      confirmationTtlSeconds: 300,
      deliveryFeePaise: 0,
      orderStatusStepSeconds: 60,
      lifecycleSimulation: 'off',
    });
  });

  it('rejects unsafe configuration', () => {
    expect(() => createCommerceConfig({ authSecret: 'short' })).toThrow();
    expect(() =>
      createCommerceConfig({ authSecret: 'x'.repeat(32), timeZone: 'Nowhere/City' }),
    ).toThrow();
    expect(() =>
      createCommerceConfig({ authSecret: 'x'.repeat(32), deliveryFeePaise: 1.5 }),
    ).toThrow();
  });

  it('maps validated environment variables', () => {
    const config = commerceConfigFromEnv({
      AUTH_SECRET: 'y'.repeat(40),
      BUSINESS_TIMEZONE: 'Asia/Kolkata',
      ENFORCE_OPENING_HOURS: false,
      CONFIRMATION_TTL_SECONDS: 120,
      DELIVERY_FEE_PAISE: 0,
      ORDER_STATUS_STEP_SECONDS: 30,
      ORDER_LIFECYCLE_SIMULATION: 'on_read',
    });
    expect(config).toMatchObject({
      enforceOpeningHours: false,
      confirmationTtlSeconds: 120,
      orderStatusStepSeconds: 30,
      lifecycleSimulation: 'on_read',
    });
    // Code that builds its own config (tests, scripts) keeps simulation off.
    expect(createCommerceConfig({ authSecret: 'x'.repeat(32) }).lifecycleSimulation).toBe('off');
  });
});
