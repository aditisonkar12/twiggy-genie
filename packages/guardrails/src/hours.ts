import { BUSINESS_TIMEZONE } from '@twiggy/shared';
import {
  decide,
  type PolicyDecision,
  type PolicyViolation,
  REASON_CODES,
  violation,
} from './reasons.js';

/**
 * Opening-hours convention
 * ------------------------
 * - `open_hours` is "HH:MM-HH:MM" in local business time (Asia/Kolkata).
 * - Half-open interval [opens, closes): open AT the opening minute, closed AT
 *   the closing minute. 10:00-23:00 accepts 10:00:00 and 22:59:59, not 23:00:00.
 * - Seconds are ignored (time is truncated to the minute).
 * - closes < opens means the interval crosses midnight: 18:00-02:00 is open
 *   18:00-23:59 and 00:00-01:59.
 * - opens == closes (e.g. "10:00-10:00") is ambiguous (0h or 24h) and is
 *   treated as INVALID, i.e. fail closed.
 * - The instant is always supplied by the caller (no hidden Date.now()), and
 *   the wall clock is derived for an explicit IANA time zone, never the
 *   server's local zone.
 */

const HOURS_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/;

export interface OpeningHours {
  /** Minutes after local midnight, 0-1439. */
  opensAtMinute: number;
  closesAtMinute: number;
  crossesMidnight: boolean;
}

/** Strictly parses "HH:MM-HH:MM". Returns null for anything else (callers fail closed). */
export function parseOpeningHours(value: unknown): OpeningHours | null {
  if (typeof value !== 'string') return null;
  const match = HOURS_PATTERN.exec(value);
  if (!match) return null;
  const [, oh, om, ch, cm] = match;
  const opensAtMinute = Number(oh) * 60 + Number(om);
  const closesAtMinute = Number(ch) * 60 + Number(cm);
  if (opensAtMinute === closesAtMinute) return null;
  return { opensAtMinute, closesAtMinute, crossesMidnight: closesAtMinute < opensAtMinute };
}

/** Minute of the day (0-1439) of `at` on the wall clock of `timeZone`, or null if either is invalid. */
export function localMinuteOfDay(at: Date, timeZone: string): number | null {
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) return null;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(at);
  } catch {
    return null; // unknown time zone
  }
  const hour = Number(parts.find((p) => p.type === 'hour')?.value);
  const minute = Number(parts.find((p) => p.type === 'minute')?.value);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
  return hour * 60 + minute;
}

/** Pure interval test using the convention above. */
export function isWithinOpeningHours(hours: OpeningHours, minuteOfDay: number): boolean {
  const { opensAtMinute: open, closesAtMinute: close } = hours;
  return hours.crossesMidnight
    ? minuteOfDay >= open || minuteOfDay < close
    : minuteOfDay >= open && minuteOfDay < close;
}

export interface RestaurantPolicyInput {
  id: string;
  isOpen: unknown;
  openHours: unknown;
}

export interface AvailabilityContext {
  /** The instant to evaluate. Required: policies never read the clock themselves. */
  at: Date;
  /** IANA zone of the opening hours. Defaults to Asia/Kolkata. */
  timeZone?: string;
  /**
   * Whether open_hours is enforced (default true). `isOpen = false` and invalid
   * hours are ALWAYS enforced regardless of this flag. Exposed only so the
   * ENFORCE_OPENING_HOURS environment setting can be honoured.
   */
  enforceOpeningHours?: boolean;
}

export type AvailabilityStatus =
  | 'accepting_orders'
  | 'closed_by_restaurant'
  | 'outside_opening_hours'
  | 'hours_unavailable'
  | 'unknown';

export interface RestaurantAvailability extends PolicyDecision {
  restaurantId: string;
  status: AvailabilityStatus;
  /** Local wall-clock time used for the decision, e.g. "23:15"; null if it could not be computed. */
  localTime: string | null;
  timeZone: string;
  openHours: OpeningHours | null;
}

/**
 * Whether a restaurant may accept an order at `context.at`.
 * This is ORDER ELIGIBILITY only. Discovery and menu browsing must not use it
 * to hide restaurants: closed restaurants stay searchable and browsable, and
 * this result tells the caller how to label them.
 *
 * Order of checks: invalid context -> isOpen=false -> invalid hours -> time.
 */
export function evaluateRestaurantAvailability(
  restaurant: RestaurantPolicyInput,
  context: AvailabilityContext,
): RestaurantAvailability {
  const timeZone = context.timeZone ?? BUSINESS_TIMEZONE;
  const enforce = context.enforceOpeningHours ?? true;
  const minute = localMinuteOfDay(context.at, timeZone);
  const hours = parseOpeningHours(restaurant.openHours);
  const base = {
    restaurantId: restaurant.id,
    timeZone,
    openHours: hours,
    localTime: minute === null ? null : formatMinute(minute),
  };
  const result = (
    status: AvailabilityStatus,
    violations: PolicyViolation[],
  ): RestaurantAvailability => ({
    ...base,
    status,
    ...decide(violations),
  });

  if (minute === null) {
    return result('unknown', [
      violation(
        REASON_CODES.EVALUATION_CONTEXT_INVALID,
        'Availability cannot be evaluated: the timestamp or time zone is invalid.',
        { timeZone },
      ),
    ]);
  }
  if (typeof restaurant.isOpen !== 'boolean') {
    return result('unknown', [
      violation(
        REASON_CODES.RESTAURANT_DATA_INVALID,
        `Restaurant ${restaurant.id} has no valid is_open flag, so it cannot accept orders.`,
        { restaurantId: restaurant.id, field: 'isOpen' },
      ),
    ]);
  }
  if (!restaurant.isOpen) {
    return result('closed_by_restaurant', [
      violation(
        REASON_CODES.RESTAURANT_CLOSED,
        `Restaurant ${restaurant.id} is closed and is not accepting orders.`,
        {
          restaurantId: restaurant.id,
        },
      ),
    ]);
  }
  if (!hours) {
    return result('hours_unavailable', [
      violation(
        REASON_CODES.RESTAURANT_HOURS_INVALID,
        `Restaurant ${restaurant.id} has missing or invalid opening hours, so it cannot accept orders.`,
        { restaurantId: restaurant.id },
      ),
    ]);
  }
  if (enforce && !isWithinOpeningHours(hours, minute)) {
    return result('outside_opening_hours', [
      violation(
        REASON_CODES.RESTAURANT_NOT_OPEN_NOW,
        `Restaurant ${restaurant.id} is open ${formatMinute(hours.opensAtMinute)}-${formatMinute(hours.closesAtMinute)} (${timeZone}); it is ${formatMinute(minute)} now.`,
        {
          restaurantId: restaurant.id,
          opensAt: formatMinute(hours.opensAtMinute),
          closesAt: formatMinute(hours.closesAtMinute),
          localTime: formatMinute(minute),
          timeZone,
        },
      ),
    ]);
  }
  return result('accepting_orders', []);
}

function formatMinute(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
}
