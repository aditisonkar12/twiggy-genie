// Offline dataset validation: reads data/source, prints the report. No database needed.
import { loadDataset, resolveDatasetDir } from '../dataset/dataset.js';
import { printDatasetReport } from './report.js';

const dir = resolveDatasetDir();
console.log(`Validating dataset in ${dir}\n`);
try {
  const { report } = loadDataset(dir);
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else printDatasetReport(report);
  process.exitCode = report.ok ? 0 : 1;
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
