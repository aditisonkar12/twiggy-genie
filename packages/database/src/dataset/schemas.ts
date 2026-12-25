import { AllergenSchema, CitySchema, DietSchema, VegTypeSchema } from '@twiggy/shared';
import { z } from 'zod';

/**
 * Strict schemas for the ORIGINAL dataset records (data/source/*.json).
 * `.strict()` rejects unknown keys, so a changed source file is reported
 * instead of being partially imported. Ranges are the documented ones,
 * widened only where the audit found the README to be wrong:
 * spice_level 0-5 (README says 1-5), price_band 1-4 (data only uses 1-3).
 */

const OPEN_HOURS = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;

export const SourceRestaurantSchema = z
  .object({
    id: z.string().regex(/^R\d{3}$/, 'must look like R001'),
    name: z.string().trim().min(1),
    city: CitySchema,
    cuisine: z.string().trim().min(1),
    description: z.string(),
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    rating: z.number().min(0).max(5),
    open_hours: z.string().regex(OPEN_HOURS, 'must be HH:MM-HH:MM'),
    is_open: z.boolean(),
    price_band: z.number().int().min(1).max(4),
  })
  .strict();
export type SourceRestaurant = z.infer<typeof SourceRestaurantSchema>;

export const SourceDishSchema = z
  .object({
    id: z.string().regex(/^D\d{4}$/, 'must look like D0001'),
    restaurant_id: z.string().regex(/^R\d{3}$/, 'must look like R001'),
    name: z.string().trim().min(1),
    veg_type: VegTypeSchema,
    jain_friendly: z.boolean(),
    spice_level: z.number().int().min(0).max(5),
    allergens: z
      .array(AllergenSchema)
      .refine((list) => new Set(list).size === list.length, 'contains duplicate allergens'),
    price: z.number().int('must be whole rupees').positive(),
    prep_minutes: z.number().int().positive(),
    rating: z.number().min(0).max(5),
  })
  .strict();
export type SourceDish = z.infer<typeof SourceDishSchema>;

export const SourceIntentSchema = z
  .object({
    id: z.number().int().positive(),
    profile: z
      .object({
        diet: DietSchema,
        allergens: z.array(AllergenSchema),
        city: CitySchema,
        budget: z.number().positive().optional(),
      })
      .strict(),
    text: z.string().min(1),
    expect: z.record(z.string(), z.unknown()),
  })
  .strict();
export type SourceIntent = z.infer<typeof SourceIntentSchema>;
