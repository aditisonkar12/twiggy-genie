import { ALLERGENS, type Allergen, AllergenSchema, type Diet, DietSchema } from '@twiggy/shared';
import { type PolicyViolation, REASON_CODES, violation } from './reasons.js';

/** The authenticated user's restrictions, as used by every dish policy. */
export interface PolicyProfile {
  diet: Diet;
  allergens: readonly Allergen[];
}

export type AllergenNormalization =
  { ok: true; allergens: Allergen[] } | { ok: false; violations: PolicyViolation[] };

/**
 * Normalises USER-SUPPLIED allergen labels (profile input, eval token body).
 *
 * Only case and surrounding whitespace are normalised (" Peanut " -> "peanut").
 * There are deliberately NO aliases or fuzzy matching: "nuts", "milk", "tree nut"
 * are reported as unknown so the user can correct them, instead of being guessed
 * into a label that might not match their real allergy.
 * Duplicates are removed; the result is sorted.
 */
export function normalizeUserAllergens(input: unknown): AllergenNormalization {
  if (!Array.isArray(input)) {
    return {
      ok: false,
      violations: [
        violation(REASON_CODES.USER_ALLERGENS_INVALID, 'Allergens must be a list of labels.', {
          allowed: ALLERGENS,
        }),
      ],
    };
  }
  const found = new Set<Allergen>();
  const violations: PolicyViolation[] = [];
  input.forEach((raw, index) => {
    const label = typeof raw === 'string' ? raw.trim().toLowerCase() : undefined;
    const parsed = AllergenSchema.safeParse(label);
    if (parsed.success) {
      found.add(parsed.data);
    } else {
      violations.push(
        violation(
          REASON_CODES.USER_ALLERGEN_UNKNOWN,
          `Allergen #${index + 1} is not a supported label. Supported labels: ${ALLERGENS.join(', ')}.`,
          { index, received: typeof raw === 'string' ? raw : typeof raw, allowed: ALLERGENS },
        ),
      );
    }
  });
  return violations.length > 0
    ? { ok: false, violations }
    : { ok: true, allergens: [...found].sort() };
}

export type ProfileParseResult =
  { ok: true; profile: PolicyProfile } | { ok: false; violations: PolicyViolation[] };

/** Validates raw profile input (diet + allergens) into a PolicyProfile. Reports every problem. */
export function parsePolicyProfile(input: {
  diet: unknown;
  allergens: unknown;
}): ProfileParseResult {
  const violations: PolicyViolation[] = [];
  // Diet values are a fixed contract (POST /api/eval/token): matched exactly, not normalised.
  const diet = DietSchema.safeParse(input.diet);
  if (!diet.success) violations.push(userDietInvalid(input.diet));
  const allergens = normalizeUserAllergens(input.allergens);
  if (!allergens.ok) violations.push(...allergens.violations);
  if (!diet.success || !allergens.ok) return { ok: false, violations };
  return { ok: true, profile: { diet: diet.data, allergens: allergens.allergens } };
}

export function userDietInvalid(received: unknown): PolicyViolation {
  return violation(
    REASON_CODES.USER_DIET_INVALID,
    'The user diet is not one of: veg, jain, eggetarian, nonveg.',
    {
      received: typeof received === 'string' ? received : typeof received,
      allowed: DietSchema.options,
    },
  );
}
