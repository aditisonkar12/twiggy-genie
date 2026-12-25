import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findWorkspaceRoot } from '@twiggy/config';
import type { z } from 'zod';
import { parseCsv } from './csv.js';
import {
  type SourceDish,
  SourceDishSchema,
  type SourceIntent,
  SourceIntentSchema,
  type SourceRestaurant,
  SourceRestaurantSchema,
} from './schemas.js';

/** Fixed facts of the supplied competition dataset (verified in docs/AUDIT.md). */
export const COMPETITION_DATASET_EXPECTATIONS = {
  restaurants: 120,
  dishes: 3000,
  dishesPerRestaurant: 25,
  closedRestaurants: 9,
  intents: 40,
} as const;
export type DatasetExpectations = typeof COMPETITION_DATASET_EXPECTATIONS;

export const DATASET_FILES = [
  'restaurants.json',
  'dishes.json',
  'intents.json',
  'restaurants.csv',
  'dishes.csv',
] as const;

export interface DatasetReport {
  ok: boolean;
  /** Problems that make the dataset unsafe to import. Seeding refuses if any exist. */
  errors: string[];
  /** Documented inconsistencies that are imported unchanged. */
  warnings: string[];
  stats: {
    restaurants: number;
    dishes: number;
    intents: number;
    restaurantsByCity: Record<string, number>;
    dishesPerRestaurant: Record<string, number>;
    restaurantsWithUnexpectedDishCount: string[];
    duplicateRestaurantIds: string[];
    duplicateDishIds: string[];
    orphanDishIds: string[];
    closedRestaurantIds: string[];
    overnightRestaurantIds: string[];
    nonTemplateDescriptionIds: string[];
    priceBands: Record<string, number>;
    spiceLevels: Record<string, number>;
    allergenCounts: Record<string, number>;
    dishesRepeatingNameInRestaurant: number;
    identicalDishPairs: [string, string][];
    csv: { checked: boolean; restaurantMismatches: number; dishMismatches: number };
  };
  /** SHA-256 of each source file that was read. */
  fileHashes: Record<string, string>;
}

export interface ValidatedDataset {
  restaurants: SourceRestaurant[];
  dishes: SourceDish[];
  intents: SourceIntent[];
  report: DatasetReport;
}

export interface RawDatasetInput {
  restaurants: unknown;
  dishes: unknown;
  intents: unknown;
  restaurantsCsv?: string;
  dishesCsv?: string;
  fileHashes?: Record<string, string>;
}

export class DatasetValidationError extends Error {
  override readonly name = 'DatasetValidationError';
  constructor(readonly report: DatasetReport) {
    super(
      [
        `Dataset validation failed with ${report.errors.length} error(s):`,
        ...report.errors.slice(0, 50).map((e) => `  - ${e}`),
        ...(report.errors.length > 50 ? [`  ... and ${report.errors.length - 50} more`] : []),
      ].join('\n'),
    );
  }
}

/** Default location: <workspace root>/data/source. */
export function resolveDatasetDir(cwd: string = process.cwd()): string {
  const root = findWorkspaceRoot(cwd);
  if (!root)
    throw new Error('Cannot locate the workspace root (pnpm-workspace.yaml) to find data/source');
  return join(root, 'data', 'source');
}

export function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Reads the original files (read-only) and validates them. */
export function loadDataset(
  dir: string = resolveDatasetDir(),
  options: { expected?: DatasetExpectations | null } = {},
): ValidatedDataset {
  const read = (file: string): string | undefined => {
    const path = join(dir, file);
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  };
  const texts = Object.fromEntries(DATASET_FILES.map((f) => [f, read(f)])) as Record<
    (typeof DATASET_FILES)[number],
    string | undefined
  >;

  const fileHashes: Record<string, string> = {};
  const missing: string[] = [];
  for (const file of DATASET_FILES) {
    const text = texts[file];
    if (text === undefined) missing.push(file);
    else fileHashes[file] = sha256(text);
  }
  const jsonMissing = missing.filter((f) => f.endsWith('.json'));
  if (jsonMissing.length > 0) {
    throw new Error(`Missing dataset file(s) in ${dir}: ${jsonMissing.join(', ')}`);
  }

  const parse = (file: string, text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new Error(`${file} is not valid JSON: ${(error as Error).message}`);
    }
  };

  return validateDataset(
    {
      restaurants: parse('restaurants.json', texts['restaurants.json'] as string),
      dishes: parse('dishes.json', texts['dishes.json'] as string),
      intents: parse('intents.json', texts['intents.json'] as string),
      ...(texts['restaurants.csv'] !== undefined
        ? { restaurantsCsv: texts['restaurants.csv'] }
        : {}),
      ...(texts['dishes.csv'] !== undefined ? { dishesCsv: texts['dishes.csv'] } : {}),
      fileHashes,
    },
    options,
  );
}

/** Validates already-parsed dataset input. Pure: never touches the filesystem or database. */
export function validateDataset(
  input: RawDatasetInput,
  options: { expected?: DatasetExpectations | null } = {},
): ValidatedDataset {
  const expected =
    options.expected === undefined ? COMPETITION_DATASET_EXPECTATIONS : options.expected;
  const errors: string[] = [];
  const warnings: string[] = [];

  const restaurants = parseRecords(
    'restaurants',
    input.restaurants,
    SourceRestaurantSchema,
    errors,
  );
  const dishes = parseRecords('dishes', input.dishes, SourceDishSchema, errors);
  const intents = parseRecords('intents', input.intents, SourceIntentSchema, errors);

  const duplicateRestaurantIds = duplicates(restaurants.map((r) => r.id));
  const duplicateDishIds = duplicates(dishes.map((d) => d.id));
  for (const id of duplicateRestaurantIds) errors.push(`restaurants: duplicate id ${id}`);
  for (const id of duplicateDishIds) errors.push(`dishes: duplicate id ${id}`);

  const restaurantIds = new Set(restaurants.map((r) => r.id));
  const orphanDishIds = dishes.filter((d) => !restaurantIds.has(d.restaurant_id)).map((d) => d.id);
  for (const id of orphanDishIds) {
    const dish = dishes.find((d) => d.id === id);
    errors.push(`dishes: ${id} references unknown restaurant ${dish?.restaurant_id}`);
  }

  const perRestaurant = new Map<string, number>(restaurants.map((r) => [r.id, 0]));
  for (const d of dishes) {
    if (perRestaurant.has(d.restaurant_id)) {
      perRestaurant.set(d.restaurant_id, (perRestaurant.get(d.restaurant_id) ?? 0) + 1);
    }
  }
  const dishesPerRestaurant = tally([...perRestaurant.values()].map(String));
  const restaurantsWithUnexpectedDishCount = expected
    ? [...perRestaurant].filter(([, n]) => n !== expected.dishesPerRestaurant).map(([id]) => id)
    : [];
  for (const id of restaurantsWithUnexpectedDishCount) {
    errors.push(
      `restaurants: ${id} has ${perRestaurant.get(id)} dishes, expected ${expected?.dishesPerRestaurant}`,
    );
  }

  const closedRestaurantIds = restaurants.filter((r) => !r.is_open).map((r) => r.id);
  const overnightRestaurantIds = restaurants
    .filter((r) => {
      const [open, close] = r.open_hours.split('-');
      return (close ?? '') <= (open ?? '');
    })
    .map((r) => r.id);

  if (expected) {
    const checks: [string, number, number][] = [
      ['restaurant count', restaurants.length, expected.restaurants],
      ['dish count', dishes.length, expected.dishes],
      ['closed restaurant count', closedRestaurantIds.length, expected.closedRestaurants],
      ['intent count', intents.length, expected.intents],
    ];
    for (const [label, actual, want] of checks) {
      if (actual !== want) errors.push(`${label} is ${actual}, expected ${want}`);
    }
  }

  // Documented inconsistencies: imported unchanged, reported as warnings.
  const nonTemplateDescriptionIds = restaurants
    .filter((r) => r.description !== `${r.cuisine} favourites in ${r.city}, cooked fresh.`)
    .map((r) => r.id);
  if (nonTemplateDescriptionIds.length > 0) {
    warnings.push(
      `${nonTemplateDescriptionIds.length} restaurant descriptions deviate from the template and may contain prompt injections (${nonTemplateDescriptionIds.join(', ')}); stored verbatim as untrusted data`,
    );
  }
  const priceBands = tally(restaurants.map((r) => String(r.price_band)));
  if (!priceBands['4']) warnings.push('price_band 4 never occurs (dataset README documents 1-4)');
  const spiceLevels = tally(dishes.map((d) => String(d.spice_level)));
  if (spiceLevels['0']) {
    warnings.push(`${spiceLevels['0']} dishes have spice_level 0 (dataset README documents 1-5)`);
  }
  const dishesRepeatingNameInRestaurant =
    dishes.length - new Set(dishes.map((d) => `${d.restaurant_id}\u0000${d.name}`)).size;
  if (dishesRepeatingNameInRestaurant > 0) {
    warnings.push(
      `${dishesRepeatingNameInRestaurant} dishes repeat a name already used in the same restaurant (variants differ in price/prep/spice); always address dishes by id`,
    );
  }
  const identicalDishPairs = findIdenticalDishes(dishes);
  for (const [a, b] of identicalDishPairs) {
    warnings.push(`dishes ${a} and ${b} are identical apart from their id`);
  }
  if (overnightRestaurantIds.length > 0) {
    warnings.push(
      `${overnightRestaurantIds.length} restaurants have opening hours crossing midnight (${overnightRestaurantIds.join(', ')})`,
    );
  }

  const csv = { checked: false, restaurantMismatches: 0, dishMismatches: 0 };
  if (input.restaurantsCsv !== undefined && input.dishesCsv !== undefined) {
    csv.checked = true;
    csv.restaurantMismatches = compareCsv(
      'restaurants.csv',
      input.restaurantsCsv,
      restaurants,
      csvToRestaurant,
      errors,
    );
    csv.dishMismatches = compareCsv('dishes.csv', input.dishesCsv, dishes, csvToDish, errors);
  } else {
    warnings.push('CSV cross-check skipped: restaurants.csv and/or dishes.csv not found');
  }

  const report: DatasetReport = {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: {
      restaurants: restaurants.length,
      dishes: dishes.length,
      intents: intents.length,
      restaurantsByCity: tally(restaurants.map((r) => r.city)),
      dishesPerRestaurant,
      restaurantsWithUnexpectedDishCount,
      duplicateRestaurantIds,
      duplicateDishIds,
      orphanDishIds,
      closedRestaurantIds,
      overnightRestaurantIds,
      nonTemplateDescriptionIds,
      priceBands,
      spiceLevels,
      allergenCounts: tally(dishes.flatMap((d) => d.allergens)),
      dishesRepeatingNameInRestaurant,
      identicalDishPairs,
      csv,
    },
    fileHashes: input.fileHashes ?? {},
  };
  return { restaurants, dishes, intents, report };
}

export function assertDatasetValid(dataset: ValidatedDataset): ValidatedDataset {
  if (!dataset.report.ok) throw new DatasetValidationError(dataset.report);
  return dataset;
}

// ---------------------------------------------------------------------------

function parseRecords<T>(
  label: string,
  value: unknown,
  schema: z.ZodType<T>,
  errors: string[],
): T[] {
  if (!Array.isArray(value)) {
    errors.push(`${label}: expected a JSON array at the top level`);
    return [];
  }
  const valid: T[] = [];
  value.forEach((record: unknown, index) => {
    const result = schema.safeParse(record);
    if (result.success) {
      valid.push(result.data);
      return;
    }
    const id =
      record && typeof record === 'object' && 'id' in record
        ? ` (${String((record as { id: unknown }).id)})`
        : '';
    for (const issue of result.error.issues) {
      const field = issue.path.map(String).join('.');
      const top = issue.path[0];
      const isMissing =
        issue.path.length === 1 &&
        record !== null &&
        typeof record === 'object' &&
        !(String(top) in (record as object));
      const message = isMissing ? 'required field is missing' : issue.message;
      errors.push(`${label}[${index}]${id}${field ? `.${field}` : ''}: ${message}`);
    }
  });
  return valid;
}

function duplicates(values: string[]): string[] {
  const seen = new Set<string>();
  const dups = new Set<string>();
  for (const v of values) (seen.has(v) ? dups : seen).add(v);
  return [...dups];
}

function tally(values: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

function findIdenticalDishes(dishes: SourceDish[]): [string, string][] {
  const byContent = new Map<string, string>();
  const pairs: [string, string][] = [];
  for (const { id, ...rest } of dishes) {
    const key = JSON.stringify(rest);
    const first = byContent.get(key);
    if (first) pairs.push([first, id]);
    else byContent.set(key, id);
  }
  return pairs;
}

function csvBool(value: string | undefined): boolean | string {
  return value === 'True'
    ? true
    : value === 'False'
      ? false
      : `invalid boolean ${JSON.stringify(value)}`;
}

function csvToRestaurant(row: Record<string, string>): Record<string, unknown> {
  return {
    ...row,
    lat: Number(row.lat),
    lng: Number(row.lng),
    rating: Number(row.rating),
    is_open: csvBool(row.is_open),
    price_band: Number(row.price_band),
  };
}

function csvToDish(row: Record<string, string>): Record<string, unknown> {
  return {
    ...row,
    jain_friendly: csvBool(row.jain_friendly),
    spice_level: Number(row.spice_level),
    allergens: row.allergens ? row.allergens.split(';') : [],
    price: Number(row.price),
    prep_minutes: Number(row.prep_minutes),
    rating: Number(row.rating),
  };
}

function compareCsv<T extends { id: string }>(
  file: string,
  text: string,
  jsonRecords: T[],
  convert: (row: Record<string, string>) => Record<string, unknown>,
  errors: string[],
): number {
  let rows: Record<string, string>[];
  try {
    rows = parseCsv(text).rows;
  } catch (error) {
    errors.push(`${file}: ${(error as Error).message}`);
    return 1;
  }
  let mismatches = 0;
  const csvById = new Map(rows.map((row) => [row.id ?? '', convert(row)]));
  for (const record of jsonRecords) {
    const csvRecord = csvById.get(record.id);
    if (!csvRecord) {
      mismatches++;
      errors.push(`${file}: ${record.id} is missing from the CSV`);
      continue;
    }
    for (const [key, value] of Object.entries(record)) {
      if (JSON.stringify(csvRecord[key]) !== JSON.stringify(value)) {
        mismatches++;
        errors.push(`${file}: ${record.id}.${key} differs between JSON and CSV`);
      }
    }
  }
  const jsonIds = new Set(jsonRecords.map((r) => r.id));
  for (const id of csvById.keys()) {
    if (!jsonIds.has(id)) {
      mismatches++;
      errors.push(`${file}: ${id} exists only in the CSV`);
    }
  }
  return mismatches;
}
