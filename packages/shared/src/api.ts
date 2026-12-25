import { z } from 'zod';
import { CITIES, CitySchema, DietSchema } from './contract.js';
import { rupeesToPaise } from './money.js';

/*
 * Request schemas shared by the REST API (and, later, the web app).
 * They validate SHAPE. Allergen labels are validated afterwards with
 * normalizeUserAllergens (@twiggy/guardrails) so there is one rule for them:
 * case/whitespace normalised, no aliases, unknown labels rejected.
 */

/** Upper bound for a stated budget (₹10,00,000). */
export const MAX_BUDGET_RUPEES = 1_000_000;

/**
 * A positive, finite rupee amount with at most two decimals, converted to
 * integer PAISE (the output of this schema is paise, not rupees).
 */
export const RupeeAmountToPaiseSchema = z
  .number()
  .refine(Number.isFinite, 'must be a finite number')
  .refine((v) => v > 0, 'must be greater than 0')
  .refine((v) => v <= MAX_BUDGET_RUPEES, `must be at most ${MAX_BUDGET_RUPEES}`)
  .refine((v) => {
    try {
      rupeesToPaise(v);
      return true;
    } catch {
      return false;
    }
  }, 'must have at most 2 decimal places')
  .transform((v) => rupeesToPaise(v));

/** One of the six dataset cities, matched case-insensitively (no aliases such as "Bangalore"). */
export const CityInputSchema = z
  .string()
  .trim()
  .transform((v) => CITIES.find((c) => c.toLowerCase() === v.toLowerCase()) ?? v)
  .pipe(CitySchema);

/** Raw allergen labels (validated later by normalizeUserAllergens). */
export const AllergenLabelsInputSchema = z.array(z.string().max(40)).max(20);

/** POST /api/eval/token: the fixed competition contract. Unknown extra fields are ignored. */
export const EvalTokenRequestSchema = z.object({
  diet: DietSchema,
  allergens: AllergenLabelsInputSchema.default([]),
  city: CityInputSchema,
  budget: RupeeAmountToPaiseSchema.nullish(),
});
export type EvalTokenRequest = z.input<typeof EvalTokenRequestSchema>;

export const EmailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());
export const PasswordSchema = z
  .string()
  .min(8, 'must be at least 8 characters')
  .max(128, 'must be at most 128 characters')
  .refine((v) => v.trim().length > 0, 'must not be only whitespace');

export const SignupRequestSchema = z
  .object({
    email: EmailSchema,
    password: PasswordSchema,
    name: z.string().trim().min(1).max(100).optional(),
    city: CityInputSchema,
    diet: DietSchema,
    allergens: AllergenLabelsInputSchema.default([]),
    budget: RupeeAmountToPaiseSchema.nullish(),
  })
  .strict();
export type SignupRequest = z.input<typeof SignupRequestSchema>;

/** Login does not validate email format, so every failure looks the same. */
export const LoginRequestSchema = z
  .object({
    email: z.string().trim().toLowerCase().max(254),
    password: z.string().min(1).max(128),
  })
  .strict();
export type LoginRequest = z.input<typeof LoginRequestSchema>;

/** PATCH /api/v1/users/me. `budget: null` clears the budget. */
export const ProfileUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(100).nullable().optional(),
    city: CityInputSchema.optional(),
    diet: DietSchema.optional(),
    allergens: AllergenLabelsInputSchema.optional(),
    budget: RupeeAmountToPaiseSchema.nullable().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'provide at least one field to update');
export type ProfileUpdate = z.input<typeof ProfileUpdateSchema>;

const Latitude = z.number().min(-90).max(90);
const Longitude = z.number().min(-180).max(180);

/** Coordinates are required: the API never fabricates a location. */
export const AddressCreateSchema = z
  .object({
    label: z.string().trim().min(1).max(50),
    addressText: z.string().trim().min(1).max(300),
    latitude: Latitude,
    longitude: Longitude,
    isDefault: z.boolean().optional(),
  })
  .strict();
export type AddressCreate = z.input<typeof AddressCreateSchema>;

export const AddressUpdateSchema = z
  .object({
    label: z.string().trim().min(1).max(50).optional(),
    addressText: z.string().trim().min(1).max(300).optional(),
    latitude: Latitude.optional(),
    longitude: Longitude.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'provide at least one field to update')
  .refine(
    (v) => (v.latitude === undefined) === (v.longitude === undefined),
    'latitude and longitude must be updated together',
  );
export type AddressUpdate = z.input<typeof AddressUpdateSchema>;
