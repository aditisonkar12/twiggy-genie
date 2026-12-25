import { describe, expect, it } from 'vitest';
import { evaluateRestaurantAvailability, localMinuteOfDay, parseOpeningHours } from './hours.js';
import { REASON_CODES } from './reasons.js';
import { ist, restaurantById, restaurants, toRestaurantInput } from './testing/dataset.js';

const DAYTIME = toRestaurantInput(restaurantById('R001')); // 10:00-23:00, open
const OVERNIGHT = toRestaurantInput(restaurantById('R010')); // 18:00-02:00, open
const CLOSED = toRestaurantInput(restaurantById('R013')); // is_open=false, 10:00-23:00

const at = (r: typeof DAYTIME, hhmm: string) =>
  evaluateRestaurantAvailability(r, { at: ist(hhmm) });
const accepting = (r: typeof DAYTIME, hhmm: string) => at(r, hhmm).allowed;

describe('opening hours parsing', () => {
  it('parses daytime and overnight intervals from the real dataset', () => {
    expect(parseOpeningHours(DAYTIME.openHours)).toEqual({
      opensAtMinute: 600,
      closesAtMinute: 1380,
      crossesMidnight: false,
    });
    expect(parseOpeningHours(OVERNIGHT.openHours)).toEqual({
      opensAtMinute: 1080,
      closesAtMinute: 120,
      crossesMidnight: true,
    });
  });

  it('rejects malformed, ambiguous and missing values', () => {
    for (const value of [
      undefined,
      null,
      '',
      '10-23',
      '10:00 - 23:00',
      '24:00-02:00',
      '10:60-11:00',
      '9:00-17:00',
      '10:00-10:00',
      1000,
    ]) {
      expect(parseOpeningHours(value)).toBeNull();
    }
  });
});

describe('daytime restaurant (R001, 10:00-23:00 IST)', () => {
  it('before opening is closed', () => {
    expect(accepting(DAYTIME, '09:59')).toBe(false);
    expect(at(DAYTIME, '09:59').violations[0]?.code).toBe(REASON_CODES.RESTAURANT_NOT_OPEN_NOW);
  });
  it('exactly at opening is open', () => expect(accepting(DAYTIME, '10:00')).toBe(true));
  it('during the day is open', () => expect(accepting(DAYTIME, '14:30')).toBe(true));
  it('one minute before closing is open', () => expect(accepting(DAYTIME, '22:59')).toBe(true));
  it('exactly at closing is closed (half-open interval)', () => {
    expect(accepting(DAYTIME, '23:00')).toBe(false);
    expect(at(DAYTIME, '23:00').status).toBe('outside_opening_hours');
  });
  it('seconds are ignored: 22:59:59 is still open', () => {
    expect(
      evaluateRestaurantAvailability(DAYTIME, { at: new Date('2026-12-25T22:59:59+05:30') })
        .allowed,
    ).toBe(true);
  });
});

describe('overnight restaurant (R010, 18:00-02:00 IST)', () => {
  it('afternoon before opening is closed', () => expect(accepting(OVERNIGHT, '17:59')).toBe(false));
  it('exactly at opening is open', () => expect(accepting(OVERNIGHT, '18:00')).toBe(true));
  it('before midnight is open', () => expect(accepting(OVERNIGHT, '23:59')).toBe(true));
  it('exactly midnight is open', () => expect(accepting(OVERNIGHT, '00:00')).toBe(true));
  it('after midnight is open', () => expect(accepting(OVERNIGHT, '01:59')).toBe(true));
  it('exactly at closing (02:00) is closed', () =>
    expect(accepting(OVERNIGHT, '02:00')).toBe(false));
  it('morning is closed', () => expect(accepting(OVERNIGHT, '10:00')).toBe(false));
});

describe('time zone handling', () => {
  it('uses Asia/Kolkata by default, independent of the server time zone', () => {
    // 17:45 UTC is 23:15 IST: R001 closed, R010 open. process.env.TZ is irrelevant.
    const instant = new Date('2026-12-25T17:45:00Z');
    expect(localMinuteOfDay(instant, 'Asia/Kolkata')).toBe(23 * 60 + 15);
    const r001 = evaluateRestaurantAvailability(DAYTIME, { at: instant });
    expect(r001).toMatchObject({ allowed: false, localTime: '23:15', timeZone: 'Asia/Kolkata' });
    expect(evaluateRestaurantAvailability(OVERNIGHT, { at: instant }).allowed).toBe(true);
  });

  it('an explicit time zone changes the wall clock', () => {
    const instant = new Date('2026-12-25T04:30:00Z'); // 10:00 IST, 04:30 UTC
    expect(evaluateRestaurantAvailability(DAYTIME, { at: instant }).allowed).toBe(true);
    expect(evaluateRestaurantAvailability(DAYTIME, { at: instant, timeZone: 'UTC' }).allowed).toBe(
      false,
    );
  });

  it('crossing the UTC date line still uses the IST date', () => {
    // 2026-12-25T19:00Z = 2026-12-26 00:30 IST.
    expect(
      evaluateRestaurantAvailability(OVERNIGHT, { at: new Date('2026-12-25T19:00:00Z') }),
    ).toMatchObject({
      allowed: true,
      localTime: '00:30',
    });
  });

  it('fails closed on an invalid timestamp or time zone', () => {
    for (const ctx of [{ at: new Date('nope') }, { at: ist('12:00'), timeZone: 'Mars/Olympus' }]) {
      const result = evaluateRestaurantAvailability(DAYTIME, ctx);
      expect(result).toMatchObject({ allowed: false, status: 'unknown', localTime: null });
      expect(result.violations[0]?.code).toBe(REASON_CODES.EVALUATION_CONTEXT_INVALID);
    }
  });
});

describe('is_open and invalid data', () => {
  it('is_open=false is always rejected, even inside its hours and with enforcement off', () => {
    for (const ctx of [{ at: ist('12:00') }, { at: ist('12:00'), enforceOpeningHours: false }]) {
      const result = evaluateRestaurantAvailability(CLOSED, ctx);
      expect(result).toMatchObject({ allowed: false, status: 'closed_by_restaurant' });
      expect(result.violations.map((v) => v.code)).toEqual([REASON_CODES.RESTAURANT_CLOSED]);
    }
  });

  it('every one of the nine closed dataset restaurants is rejected at every hour', () => {
    const closed = restaurants.filter((r) => !r.is_open);
    expect(closed).toHaveLength(9);
    for (const r of closed) {
      for (let hour = 0; hour < 24; hour++) {
        const hhmm = `${String(hour).padStart(2, '0')}:30`;
        expect(
          evaluateRestaurantAvailability(toRestaurantInput(r), { at: ist(hhmm) }).allowed,
        ).toBe(false);
      }
    }
  });

  it('invalid or missing hours fail closed, even with enforcement off', () => {
    for (const openHours of [undefined, '', 'always', '10:00-10:00']) {
      for (const enforceOpeningHours of [true, false]) {
        const result = evaluateRestaurantAvailability(
          { ...DAYTIME, openHours },
          { at: ist('12:00'), enforceOpeningHours },
        );
        expect(result).toMatchObject({ allowed: false, status: 'hours_unavailable' });
        expect(result.violations[0]?.code).toBe(REASON_CODES.RESTAURANT_HOURS_INVALID);
      }
    }
  });

  it('a malformed is_open flag fails closed', () => {
    for (const isOpen of [undefined, 'true', 1, null]) {
      expect(
        evaluateRestaurantAvailability({ ...DAYTIME, isOpen }, { at: ist('12:00') }).violations[0]
          ?.code,
      ).toBe(REASON_CODES.RESTAURANT_DATA_INVALID);
    }
  });

  it('enforceOpeningHours=false only skips the time-of-day check', () => {
    expect(
      evaluateRestaurantAvailability(DAYTIME, { at: ist('03:00'), enforceOpeningHours: false })
        .allowed,
    ).toBe(true);
  });

  it('describes but never removes restaurants (discovery is separate from eligibility)', () => {
    const results = restaurants.map((r) =>
      evaluateRestaurantAvailability(toRestaurantInput(r), { at: ist('12:00') }),
    );
    expect(results).toHaveLength(120); // one labelled result per restaurant, closed ones included
    expect(results.filter((r) => r.status === 'closed_by_restaurant')).toHaveLength(9);
    expect(results.filter((r) => r.status === 'outside_opening_hours')).toHaveLength(12); // overnight ones at noon
    expect(results.filter((r) => r.allowed)).toHaveLength(99);
  });
});
