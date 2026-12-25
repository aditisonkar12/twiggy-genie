import type { DatasetReport } from '../dataset/dataset.js';

/** Human-readable dataset validation report. */
export function printDatasetReport(report: DatasetReport): void {
  const s = report.stats;
  const list = (ids: string[]) => (ids.length ? ids.join(', ') : 'none');
  console.log(`Restaurants:            ${s.restaurants}`);
  console.log(`Dishes:                 ${s.dishes}`);
  console.log(`Intents:                ${s.intents}`);
  console.log(`Restaurants per city:   ${JSON.stringify(s.restaurantsByCity)}`);
  console.log(
    `Dishes per restaurant:  ${JSON.stringify(s.dishesPerRestaurant)} (count -> restaurants)`,
  );
  console.log(
    `Duplicate IDs:          restaurants ${list(s.duplicateRestaurantIds)}; dishes ${list(s.duplicateDishIds)}`,
  );
  console.log(`Orphan dishes:          ${list(s.orphanDishIds)}`);
  console.log(
    `Closed restaurants:     ${s.closedRestaurantIds.length} (${list(s.closedRestaurantIds)})`,
  );
  console.log(
    `Overnight hours:        ${s.overnightRestaurantIds.length} (${list(s.overnightRestaurantIds)})`,
  );
  console.log(`Price bands:            ${JSON.stringify(s.priceBands)}`);
  console.log(`Spice levels:           ${JSON.stringify(s.spiceLevels)}`);
  console.log(`Allergen labels:        ${JSON.stringify(s.allergenCounts)}`);
  console.log(
    `CSV cross-check:        ${s.csv.checked ? `${s.csv.restaurantMismatches + s.csv.dishMismatches} mismatches` : 'skipped'}`,
  );
  if (report.warnings.length) {
    console.log(`\nDocumented inconsistencies (imported unchanged): ${report.warnings.length}`);
    for (const w of report.warnings) console.log(`  ! ${w}`);
  }
  if (report.errors.length) {
    console.log(`\nERRORS (${report.errors.length}) - the dataset will NOT be imported:`);
    for (const e of report.errors.slice(0, 100)) console.log(`  x ${e}`);
  } else {
    console.log('\nValidation: OK (no errors)');
  }
}
