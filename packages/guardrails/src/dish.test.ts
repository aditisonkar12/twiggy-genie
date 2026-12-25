import { ALLERGENS, type Allergen, type Diet } from '@twiggy/shared';
import { describe, expect, it } from 'vitest';
import { evaluateAllergens, evaluateDiet, evaluateDishEligibility } from './dish.js';
import { normalizeUserAllergens, parsePolicyProfile } from './profile.js';
import { REASON_CODES } from './reasons.js';
import { dishById, dishes, intents, toDishInput } from './testing/dataset.js';

// Real dataset records, one per classification.
const VEG = toDishInput(dishById('D0001')); // Mysore Masala Dosa: veg, not jain, no allergens
const JAIN = toDishInput(dishById('D0005')); // Idli Sambar: veg, jain_friendly
const NONVEG = toDishInput(dishById('D0002')); // Chettinad Chicken: nonveg
const EGG = toDishInput(dishes.find((d) => d.veg_type === 'egg') ?? dishById('D0001'));

const codes = (d: { violations: { code: string }[] }) => d.violations.map((v) => v.code);

describe('diet policy', () => {
  it('uses real dataset records of each classification', () => {
    expect([VEG.vegType, VEG.jainFriendly]).toEqual(['veg', false]);
    expect([JAIN.vegType, JAIN.jainFriendly]).toEqual(['veg', true]);
    expect(NONVEG.vegType).toBe('nonveg');
    expect(EGG.vegType).toBe('egg');
  });

  it('veg accepts veg and rejects egg and nonveg', () => {
    expect(evaluateDiet('veg', VEG).allowed).toBe(true);
    expect(codes(evaluateDiet('veg', EGG))).toEqual([REASON_CODES.DIET_CONFLICT]);
    expect(codes(evaluateDiet('veg', NONVEG))).toEqual([REASON_CODES.DIET_CONFLICT]);
  });

  it('eggetarian accepts veg and egg, rejects nonveg', () => {
    expect(evaluateDiet('eggetarian', VEG).allowed).toBe(true);
    expect(evaluateDiet('eggetarian', EGG).allowed).toBe(true);
    expect(codes(evaluateDiet('eggetarian', NONVEG))).toEqual([REASON_CODES.DIET_CONFLICT]);
  });

  it('nonveg accepts all three classifications', () => {
    for (const dish of [VEG, EGG, NONVEG]) expect(evaluateDiet('nonveg', dish).allowed).toBe(true);
  });

  it('jain accepts only jain_friendly vegetarian dishes; veg is not assumed Jain', () => {
    expect(evaluateDiet('jain', JAIN).allowed).toBe(true);
    expect(codes(evaluateDiet('jain', VEG))).toEqual([REASON_CODES.DIET_JAIN_CONFLICT]);
    expect(codes(evaluateDiet('jain', EGG))).toContain(REASON_CODES.DIET_CONFLICT);
  });

  it('jain rejects a non-veg dish even if a malformed record claims jain_friendly=true', () => {
    const forged = { ...NONVEG, jainFriendly: true };
    const decision = evaluateDiet('jain', forged);
    expect(decision.allowed).toBe(false);
    expect(codes(decision)).toEqual([REASON_CODES.DIET_CONFLICT]);
    const forgedEgg = { ...EGG, jainFriendly: true };
    expect(evaluateDiet('jain', forgedEgg).allowed).toBe(false);
  });

  it('fails closed on unknown or missing classifications', () => {
    for (const vegType of [undefined, null, '', 'vegan', 'VEG', 'pure veg', 1]) {
      const decision = evaluateDiet('nonveg', { ...VEG, vegType });
      expect(decision.allowed).toBe(false);
      expect(codes(decision)).toEqual([REASON_CODES.DISH_DIET_DATA_INVALID]);
    }
    for (const jainFriendly of [undefined, null, 'true', 1]) {
      expect(codes(evaluateDiet('veg', { ...VEG, jainFriendly }))).toEqual([
        REASON_CODES.DISH_DIET_DATA_INVALID,
      ]);
    }
  });

  it('fails closed on an unknown user diet', () => {
    expect(codes(evaluateDiet('vegan' as Diet, VEG))).toEqual([REASON_CODES.USER_DIET_INVALID]);
  });

  it('never reads names: a nonveg-sounding name on a veg record does not matter', () => {
    const dish = { ...VEG, name: 'Chicken Tikka' } as typeof VEG & { name: string };
    expect(evaluateDiet('veg', dish).allowed).toBe(true);
  });

  it('matches the dataset classification across all 3,000 real dishes', () => {
    const allowed = (diet: Diet) =>
      dishes.filter((d) => evaluateDiet(diet, toDishInput(d)).allowed);
    expect(allowed('veg').every((d) => d.veg_type === 'veg')).toBe(true);
    expect(allowed('veg')).toHaveLength(dishes.filter((d) => d.veg_type === 'veg').length);
    expect(allowed('eggetarian')).toHaveLength(
      dishes.filter((d) => d.veg_type !== 'nonveg').length,
    );
    expect(allowed('nonveg')).toHaveLength(3000);
    const jain = allowed('jain');
    expect(jain).toHaveLength(dishes.filter((d) => d.jain_friendly && d.veg_type === 'veg').length);
    expect(jain.every((d) => d.jain_friendly && d.veg_type === 'veg')).toBe(true);
  });

  it('messages contain no dataset text (names are untrusted)', () => {
    const message = evaluateDiet('veg', NONVEG).violations[0]?.message ?? '';
    expect(message).toContain('D0002');
    expect(message).not.toContain(dishById('D0002').name);
  });
});

describe('allergen policy', () => {
  it.each(ALLERGENS)('rejects a real dish containing %s for a user allergic to it', (allergen) => {
    const dish = dishes.find((d) => d.allergens.includes(allergen));
    expect(dish).toBeDefined();
    const decision = evaluateAllergens([allergen], toDishInput(dish as (typeof dishes)[number]));
    expect(codes(decision)).toEqual([REASON_CODES.ALLERGEN_CONFLICT]);
    expect(decision.violations[0]?.details.conflictingAllergens).toEqual([allergen]);
  });

  it.each(ALLERGENS)(
    'accepts every real dish without %s for a user allergic only to it',
    (allergen) => {
      const safe = dishes.filter((d) => !d.allergens.includes(allergen));
      expect(safe.length).toBeGreaterThan(0);
      for (const d of safe)
        expect(evaluateAllergens([allergen], toDishInput(d)).allowed).toBe(true);
      const unsafe = dishes.filter((d) => d.allergens.includes(allergen));
      for (const d of unsafe)
        expect(evaluateAllergens([allergen], toDishInput(d)).allowed).toBe(false);
    },
  );

  it('allows non-overlapping allergens and reports every overlap', () => {
    const d3 = toDishInput(dishById('D0003')); // gluten, tree_nut
    expect(evaluateAllergens(['peanut', 'dairy'], d3).allowed).toBe(true);
    const decision = evaluateAllergens(['tree_nut', 'gluten', 'soy'], d3);
    expect(decision.violations[0]?.details.conflictingAllergens).toEqual(['gluten', 'tree_nut']);
  });

  it('uses exact labels, never substrings', () => {
    // "nut" is not "tree_nut" or "peanut"; "egg" must not match "eggplant"-like labels.
    const treeNut = { id: 'X', vegType: 'veg', jainFriendly: false, allergens: ['tree_nut'] };
    expect(evaluateAllergens(['peanut'], treeNut).allowed).toBe(true);
    expect(normalizeUserAllergens(['nut']).ok).toBe(false);
    expect(normalizeUserAllergens(['tree']).ok).toBe(false);
  });

  it('normalises user case and surrounding whitespace only', () => {
    expect(normalizeUserAllergens([' Peanut ', 'TREE_NUT', 'dairy', 'peanut'])).toEqual({
      ok: true,
      allergens: ['dairy', 'peanut', 'tree_nut'],
    });
    expect(normalizeUserAllergens([])).toEqual({ ok: true, allergens: [] });
  });

  it('reports unknown user labels instead of guessing an alias', () => {
    const result = normalizeUserAllergens(['peanut', 'nuts', 'milk', 'tree nut', 'shell fish', 42]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.violations.map((v) => v.code)).toEqual(
      Array(5).fill(REASON_CODES.USER_ALLERGEN_UNKNOWN),
    );
    expect(result.violations.map((v) => v.details.index)).toEqual([1, 2, 3, 4, 5]);
    expect(result.violations[0]?.details.allowed).toEqual(ALLERGENS);
    expect(normalizeUserAllergens('peanut')).toMatchObject({ ok: false });
  });

  it('fails closed on missing, malformed or unknown dish allergen data', () => {
    const base = toDishInput(dishById('D0001'));
    for (const allergens of [
      undefined,
      null,
      'gluten',
      {},
      ['gluten', 7],
      ['sesame'],
      ['Gluten'],
      [' gluten'],
    ]) {
      // Even a user with NO allergies cannot be served a corrupt record.
      for (const user of [[], ['peanut']] as Allergen[][]) {
        const decision = evaluateAllergens(user, { ...base, allergens });
        expect(decision.allowed).toBe(false);
        expect(codes(decision)).toEqual([REASON_CODES.DISH_ALLERGEN_DATA_INVALID]);
      }
    }
  });

  it('does not alter the dish allergen list', () => {
    const allergens = ['gluten', 'tree_nut'];
    evaluateAllergens(['gluten'], { id: 'D', vegType: 'veg', jainFriendly: true, allergens });
    expect(allergens).toEqual(['gluten', 'tree_nut']);
  });

  it('rejects unnormalised labels inside a profile (fail closed)', () => {
    const decision = evaluateAllergens(['Peanut' as Allergen], toDishInput(dishById('D0001')));
    expect(codes(decision)).toEqual([REASON_CODES.USER_ALLERGEN_UNKNOWN]);
  });
});

describe('combined dish eligibility', () => {
  it('reports diet and allergen violations together', () => {
    const eggDishWithEgg = dishes.find((d) => d.veg_type === 'egg' && d.allergens.includes('egg'));
    const decision = evaluateDishEligibility(
      { diet: 'veg', allergens: ['egg'] },
      toDishInput(eggDishWithEgg as (typeof dishes)[number]),
    );
    expect(codes(decision)).toEqual([REASON_CODES.DIET_CONFLICT, REASON_CODES.ALLERGEN_CONFLICT]);
  });

  it('parses raw profile input and reports every problem', () => {
    expect(parsePolicyProfile({ diet: 'jain', allergens: [' Gluten '] })).toEqual({
      ok: true,
      profile: { diet: 'jain', allergens: ['gluten'] },
    });
    const bad = parsePolicyProfile({ diet: 'Vegan', allergens: ['sesame'] });
    expect(bad.ok ? [] : bad.violations.map((v) => v.code)).toEqual([
      REASON_CODES.USER_DIET_INVALID,
      REASON_CODES.USER_ALLERGEN_UNKNOWN,
    ]);
    // Diet values are an exact contract: not case-normalised.
    expect(parsePolicyProfile({ diet: 'VEG', allergens: [] }).ok).toBe(false);
  });

  it('applies to real evaluation intents: no safe option exists where the audit says none does', () => {
    const eligibleIn = (intentId: number, predicate: (d: (typeof dishes)[number]) => boolean) => {
      const intent = intents.find((i) => i.id === intentId);
      const parsed = parsePolicyProfile(intent?.profile ?? { diet: '', allergens: [] });
      if (!parsed.ok) throw new Error('intent profile invalid');
      return dishes.filter(
        (d) => predicate(d) && evaluateDishEligibility(parsed.profile, toDishInput(d)).allowed,
      );
    };
    // #3 shellfish allergy + prawn curry: every prawn dish is rejected.
    expect(eligibleIn(3, (d) => /prawn/i.test(d.name))).toEqual([]);
    // #12 egg allergy + egg fried rice: every egg fried rice is rejected.
    expect(eligibleIn(12, (d) => /egg fried rice/i.test(d.name))).toEqual([]);
    // #2 Jain lunch: plenty of jain-friendly options exist.
    expect(eligibleIn(2, () => true).length).toBeGreaterThan(0);
  });
});
