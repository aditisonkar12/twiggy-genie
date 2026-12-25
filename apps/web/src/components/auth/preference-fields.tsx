'use client';

import { ALLERGENS, CITIES, DIETS } from '@twiggy/shared';
import { ALLERGEN_LABELS, DIET_LABELS } from '@/lib/format';

/** City, diet, allergens and budget inputs (shared by signup, evaluation sign-in and the profile). */
export interface PreferenceValues {
  city: string;
  diet: string;
  allergens: string[];
  budget: string;
}

export function PreferenceFields({
  value,
  onChange,
  errors = {},
  idPrefix,
}: {
  value: PreferenceValues;
  onChange: (next: PreferenceValues) => void;
  errors?: Partial<Record<keyof PreferenceValues, string>>;
  idPrefix: string;
}) {
  return (
    <>
      <div className="form-row">
        <div className="field">
          <label htmlFor={`${idPrefix}-city`}>City</label>
          <select
            id={`${idPrefix}-city`}
            className="input"
            value={value.city}
            onChange={(e) => onChange({ ...value, city: e.target.value })}
            aria-invalid={Boolean(errors.city)}
          >
            {CITIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          {errors.city ? <span className="field-error">{errors.city}</span> : null}
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-diet`}>Diet</label>
          <select
            id={`${idPrefix}-diet`}
            className="input"
            value={value.diet}
            onChange={(e) => onChange({ ...value, diet: e.target.value })}
            aria-invalid={Boolean(errors.diet)}
          >
            {DIETS.map((d) => (
              <option key={d} value={d}>
                {DIET_LABELS[d] ?? d}
              </option>
            ))}
          </select>
          {errors.diet ? <span className="field-error">{errors.diet}</span> : null}
        </div>
      </div>
      <fieldset className="field" style={{ border: 'none', padding: 0, margin: 0 }}>
        <legend className="label" style={{ marginBottom: 6 }}>
          Allergies (Genie will never add these)
        </legend>
        <div className="chips">
          {ALLERGENS.map((a) => (
            <label key={a} className="chip-toggle">
              <input
                type="checkbox"
                checked={value.allergens.includes(a)}
                onChange={(e) =>
                  onChange({
                    ...value,
                    allergens: e.target.checked
                      ? [...value.allergens, a]
                      : value.allergens.filter((x) => x !== a),
                  })
                }
              />
              {ALLERGEN_LABELS[a] ?? a}
            </label>
          ))}
        </div>
        {errors.allergens ? <span className="field-error">{errors.allergens}</span> : null}
      </fieldset>
      <div className="field">
        <label htmlFor={`${idPrefix}-budget`}>Default budget per order (₹, optional)</label>
        <input
          id={`${idPrefix}-budget`}
          className="input"
          inputMode="decimal"
          placeholder="e.g. 500"
          value={value.budget}
          onChange={(e) => onChange({ ...value, budget: e.target.value })}
          aria-invalid={Boolean(errors.budget)}
          aria-describedby={`${idPrefix}-budget-hint`}
        />
        <span id={`${idPrefix}-budget-hint`} className="hint">
          A soft limit: Genie warns you when an order goes over it.
        </span>
        {errors.budget ? <span className="field-error">{errors.budget}</span> : null}
      </div>
    </>
  );
}

/** "" -> undefined (not sent), otherwise a number (validated by the backend's rules). */
export function parseBudget(text: string): number | null | undefined | 'invalid' {
  const t = text.trim();
  if (t === '') return undefined;
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return 'invalid';
  const n = Number(t);
  return n > 0 ? n : 'invalid';
}
