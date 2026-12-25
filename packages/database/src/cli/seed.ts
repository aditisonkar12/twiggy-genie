// Validates data/source, then idempotently seeds the catalog and verifies it.
import { checkDatabaseConnection } from '../client.js';
import { loadDataset } from '../dataset/dataset.js';
import { seedCatalog } from '../seed/catalog.js';
import { verifyCatalog } from '../seed/verify.js';
import { printDatasetReport } from './report.js';
import { printHeading, runDatabaseCli } from './run.js';

await runDatabaseCli('db:seed', async (prisma) => {
  printHeading('Dataset validation');
  const dataset = loadDataset();
  printDatasetReport(dataset.report);
  if (!dataset.report.ok) return false;

  printHeading('Database');
  const info = await checkDatabaseConnection(prisma);
  console.log(
    `Connected: database "${info.database}", schema "${info.schema}", PostgreSQL ${info.serverVersion}`,
  );

  printHeading('Seeding catalog');
  const result = await seedCatalog(prisma, { dataset });
  for (const [label, c] of [
    ['Restaurants', result.restaurants],
    ['Dishes', result.dishes],
  ] as const) {
    console.log(
      `${label.padEnd(12)} total ${c.total}: inserted ${c.inserted}, updated ${c.updated}, unchanged ${c.unchanged}`,
    );
  }
  if (result.extraRestaurantIds.length || result.extraDishIds.length) {
    console.log(
      `Note: rows not in the dataset were left untouched: restaurants [${result.extraRestaurantIds.join(', ')}], dishes [${result.extraDishIds.join(', ')}]`,
    );
  }
  console.log(`Completed in ${result.durationMs} ms (single transaction)`);

  printHeading('Verification against data/source');
  const verification = await verifyCatalog(prisma, { dataset });
  const c = verification.counts;
  console.log(
    `Restaurants ${c.restaurants}, dishes ${c.dishes}, closed ${c.closedRestaurants}, overnight ${c.overnightRestaurants}`,
  );
  console.log(
    `Dishes per restaurant: ${JSON.stringify(c.dishesPerRestaurant)}; orphan dishes: ${c.orphanDishes}`,
  );
  console.log(`Field mismatches: ${verification.mismatches.length}`);
  for (const m of verification.mismatches) console.log(`  x ${m}`);
  console.log(
    verification.ok
      ? '\nSeed verified: database matches the dataset exactly.'
      : '\nVerification FAILED.',
  );
  return verification.ok;
});
