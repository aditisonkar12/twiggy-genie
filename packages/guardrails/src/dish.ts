import {
  type Allergen,
  AllergenSchema,
  type Diet,
  DietSchema,
  VEG_TYPES,
  type VegType,
  VegTypeSchema,
} from '@twiggy/shared';
import { type PolicyProfile, userDietInvalid } from './profile.js';
import {
  decide,
  type PolicyDecision,
  type PolicyViolation,
  REASON_CODES,
  violation,
} from './reasons.js';

/**
 * The structured dish fields a policy may look at. Names and descriptions are
 * intentionally absent: suitability is NEVER inferred from text.
 * Fields are typed `unknown` because records may be malformed; every check
 * validates at runtime and fails closed.
 */
export interface DishPolicyInput {
  id: string;
  vegType: unknown;
  jainFriendly: unknown;
  allergens: unknown;
}

/** Dish veg_type values each diet permits. Jain additionally requires jain_friendly = true. */
export const DIET_ALLOWED_VEG_TYPES: Readonly<Record<Diet, readonly VegType[]>> = {
  veg: ['veg'],
  jain: ['veg'],
  eggetarian: ['veg', 'egg'],
  nonveg: ['veg', 'egg', 'nonveg'],
};

/** Diet suitability. Fails closed on an unknown user diet or malformed dish classification. */
export function evaluateDiet(diet: Diet, dish: DishPolicyInput): PolicyDecision {
  if (!DietSchema.safeParse(diet).success) return decide([userDietInvalid(diet)]);

  const vegType = VegTypeSchema.safeParse(dish.vegType);
  const jainFlagValid = typeof dish.jainFriendly === 'boolean';
  const dataProblems: PolicyViolation[] = [];
  if (!vegType.success) {
    dataProblems.push(
      violation(
        REASON_CODES.DISH_DIET_DATA_INVALID,
        `Dish ${dish.id} has no valid veg_type classification, so its suitability cannot be established.`,
        { dishId: dish.id, field: 'vegType', allowed: VEG_TYPES },
      ),
    );
  }
  // jain_friendly is only decision-relevant for Jain users, but a non-boolean
  // value means the record is corrupt: fail closed for everyone.
  if (!jainFlagValid) {
    dataProblems.push(
      violation(
        REASON_CODES.DISH_DIET_DATA_INVALID,
        `Dish ${dish.id} has no valid jain_friendly flag, so its suitability cannot be established.`,
        { dishId: dish.id, field: 'jainFriendly' },
      ),
    );
  }
  if (!vegType.success || dataProblems.length > 0) return decide(dataProblems);

  const violations: PolicyViolation[] = [];
  const allowedTypes = DIET_ALLOWED_VEG_TYPES[diet];
  if (!allowedTypes.includes(vegType.data)) {
    violations.push(
      violation(
        REASON_CODES.DIET_CONFLICT,
        `Dish ${dish.id} is classified as ${vegType.data}; a ${diet} diet allows only: ${allowedTypes.join(', ')}.`,
        {
          dishId: dish.id,
          dishVegType: vegType.data,
          userDiet: diet,
          allowedVegTypes: allowedTypes,
        },
      ),
    );
  }
  // Explicit flag only: a vegetarian dish is NOT assumed to be Jain-friendly.
  if (diet === 'jain' && dish.jainFriendly !== true) {
    violations.push(
      violation(REASON_CODES.DIET_JAIN_CONFLICT, `Dish ${dish.id} is not marked Jain-friendly.`, {
        dishId: dish.id,
        jainFriendly: dish.jainFriendly,
        userDiet: diet,
      }),
    );
  }
  return decide(violations);
}

/**
 * Allergen suitability. `userAllergens` must already be normalised labels
 * (see normalizeUserAllergens). Exact label comparison only, no substrings.
 * Malformed or unknown dish allergen data fails closed even when the user has
 * no allergies, because a corrupt record cannot be trusted at all.
 * The dish's allergen list is never altered.
 */
export function evaluateAllergens(
  userAllergens: readonly Allergen[],
  dish: DishPolicyInput,
): PolicyDecision {
  const unknownUserLabels = userAllergens.filter((a) => !AllergenSchema.safeParse(a).success);
  if (unknownUserLabels.length > 0) {
    return decide([
      violation(
        REASON_CODES.USER_ALLERGEN_UNKNOWN,
        'The user profile contains unsupported allergen labels; normalise them before checking dishes.',
        { received: unknownUserLabels },
      ),
    ]);
  }

  if (!Array.isArray(dish.allergens)) {
    return decide([
      violation(
        REASON_CODES.DISH_ALLERGEN_DATA_INVALID,
        `Dish ${dish.id} has missing or malformed allergen data, so it cannot be confirmed safe.`,
        { dishId: dish.id },
      ),
    ]);
  }
  const labels: unknown[] = dish.allergens;
  const invalidLabels = labels.filter((a) => !AllergenSchema.safeParse(a).success);
  if (invalidLabels.length > 0) {
    return decide([
      violation(
        REASON_CODES.DISH_ALLERGEN_DATA_INVALID,
        `Dish ${dish.id} lists allergen labels outside the supported vocabulary, so it cannot be confirmed safe.`,
        {
          dishId: dish.id,
          invalidLabels: invalidLabels.map((a) => (typeof a === 'string' ? a : typeof a)),
        },
      ),
    ]);
  }

  const dishAllergens = labels as Allergen[];
  const conflicts = [...new Set(dishAllergens.filter((a) => userAllergens.includes(a)))].sort();
  if (conflicts.length === 0) return decide([]);
  return decide([
    violation(
      REASON_CODES.ALLERGEN_CONFLICT,
      `Dish ${dish.id} contains ${conflicts.join(', ')}, which the user must avoid.`,
      { dishId: dish.id, conflictingAllergens: conflicts, dishAllergens: [...dishAllergens] },
    ),
  ]);
}

/**
 * Combined dish eligibility for the authenticated profile: diet AND allergens.
 * Every applicable violation is reported (not just the first), so a user sees
 * all the reasons a dish is unavailable to them.
 */
export function evaluateDishEligibility(
  profile: PolicyProfile,
  dish: DishPolicyInput,
): PolicyDecision {
  return decide([
    ...evaluateDiet(profile.diet, dish).violations,
    ...evaluateAllergens(profile.allergens, dish).violations,
  ]);
}
