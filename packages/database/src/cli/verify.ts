// Verifies that the database catalog matches data/source exactly. Read-only.
import { checkDatabaseConnection } from '../client.js';
import { loadDataset } from '../dataset/dataset.js';
import { verifyCatalog } from '../seed/verify.js';
import { printHeading, runDatabaseCli } from './run.js';

await runDatabaseCli('db:verify', async (prisma) => {
  const dataset = loadDataset();
  printHeading('Dataset file hashes (SHA-256)');
  for (const [file, hash] of Object.entries(dataset.report.fileHashes))
    console.log(`${hash}  ${file}`);

  const info = await checkDatabaseConnection(prisma);
  printHeading(`Catalog in "${info.database}"."${info.schema}"`);
  const v = await verifyCatalog(prisma, { dataset });
  console.log(`Restaurants:           ${v.counts.restaurants}`);
  console.log(`Dishes:                ${v.counts.dishes}`);
  console.log(`Dishes per restaurant: ${JSON.stringify(v.counts.dishesPerRestaurant)}`);
  console.log(`Closed restaurants:    ${v.counts.closedRestaurants}`);
  console.log(`Overnight hours:       ${v.counts.overnightRestaurants}`);
  console.log(`Orphan dishes:         ${v.counts.orphanDishes}`);
  console.log(
    `Missing from DB:       restaurants ${v.missingRestaurantIds.length}, dishes ${v.missingDishIds.length}`,
  );
  console.log(
    `Not in dataset:        restaurants ${v.extraRestaurantIds.length}, dishes ${v.extraDishIds.length}`,
  );
  console.log(`Field mismatches:      ${v.mismatches.length}`);
  for (const m of v.mismatches) console.log(`  x ${m}`);
  console.log(
    v.ok
      ? '\nOK: database catalog matches the dataset exactly.'
      : '\nFAILED: see differences above.',
  );
  return v.ok;
});
