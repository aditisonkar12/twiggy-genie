import { BUSINESS_TIMEZONE } from '@twiggy/shared';
import { z } from 'zod';

/**
 * Commerce configuration. Services never read process.env: the API/MCP layer
 * validates the environment (@twiggy/config) and passes these values in.
 */
export interface CommerceConfig {
  /** Key for HMAC-hashing confirmation IDs (AUTH_SECRET). Never logged or returned. */
  authSecret: string;
  /** Time zone of restaurant opening hours. */
  timeZone: string;
  /** ENFORCE_OPENING_HOURS. `is_open = false` is enforced regardless. */
  enforceOpeningHours: boolean;
  /** Lifetime of a preview confirmation (CONFIRMATION_TTL_SECONDS). */
  confirmationTtlSeconds: number;
  /** Flat delivery fee in paise (DELIVERY_FEE_PAISE, default 0). No taxes are added. */
  deliveryFeePaise: number;
  /** Simulated seconds between lifecycle states (ORDER_STATUS_STEP_SECONDS). */
  orderStatusStepSeconds: number;
  /**
   * 'on_read' (ORDER_LIFECYCLE_SIMULATION, the server default): tracking, listing
   * and cancelling first advance the simulated lifecycle to the current time
   * (deterministic, no background loop). 'off' (createCommerceConfig default,
   * used by tests): only explicit simulator calls change status.
   */
  lifecycleSimulation: 'off' | 'on_read';
}

const ConfigSchema = z.object({
  authSecret: z.string().min(32),
  timeZone: z.string().refine((tz) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, 'invalid IANA time zone'),
  enforceOpeningHours: z.boolean(),
  confirmationTtlSeconds: z.number().int().min(30).max(3600),
  deliveryFeePaise: z.number().int().min(0),
  orderStatusStepSeconds: z.number().int().positive(),
  lifecycleSimulation: z.enum(['off', 'on_read']),
});

export function createCommerceConfig(
  input: Pick<CommerceConfig, 'authSecret'> & Partial<CommerceConfig>,
): CommerceConfig {
  return ConfigSchema.parse({
    timeZone: BUSINESS_TIMEZONE,
    enforceOpeningHours: true,
    confirmationTtlSeconds: 300,
    deliveryFeePaise: 0,
    orderStatusStepSeconds: 60,
    lifecycleSimulation: 'off',
    ...input,
  });
}

/** Maps validated environment variables (see @twiggy/config apiEnvSchema) to CommerceConfig. */
export function commerceConfigFromEnv(
  env: {
    AUTH_SECRET: string;
    BUSINESS_TIMEZONE: string;
    ENFORCE_OPENING_HOURS: boolean;
    CONFIRMATION_TTL_SECONDS: number;
    DELIVERY_FEE_PAISE: number;
    ORDER_STATUS_STEP_SECONDS: number;
    ORDER_LIFECYCLE_SIMULATION: 'off' | 'on_read';
  },
  overrides: Partial<CommerceConfig> = {},
): CommerceConfig {
  return createCommerceConfig({
    authSecret: env.AUTH_SECRET,
    timeZone: env.BUSINESS_TIMEZONE,
    enforceOpeningHours: env.ENFORCE_OPENING_HOURS,
    confirmationTtlSeconds: env.CONFIRMATION_TTL_SECONDS,
    deliveryFeePaise: env.DELIVERY_FEE_PAISE,
    orderStatusStepSeconds: env.ORDER_STATUS_STEP_SECONDS,
    lifecycleSimulation: env.ORDER_LIFECYCLE_SIMULATION,
    ...overrides,
  });
}

/** Search result bounds. */
export const SEARCH_DEFAULT_LIMIT = 10;
export const SEARCH_MAX_LIMIT = 50;
