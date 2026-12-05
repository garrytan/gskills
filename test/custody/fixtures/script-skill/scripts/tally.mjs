// Reads a receipts file of "date,amount,payee" lines and prints the rows it
// parsed as JSON. It exits 3 if any provider key reached its environment, so
// a test that finds a job fed also shows the check ran without one.
import { readFileSync } from 'node:fs';

if (Object.keys(process.env).some((k) => /API_KEY/.test(k))) process.exit(3);
const file = process.argv[2];
if (!file) {
  console.error('usage: tally.mjs <receipts.csv>');
  process.exit(2);
}
if (process.env.TALLY_HANG || readFileSync(file, 'utf8').includes('HANG')) for (;;);
const rows = readFileSync(file, 'utf8')
  .split('\n')
  .map((l) => /^(\d{4}-\d\d-\d\d),(\d+\.\d\d),(.+)$/.exec(l.trim()))
  .filter(Boolean)
  .map(([, date, amount, payee]) => ({ date, amount: Number(amount), payee }));
console.log(JSON.stringify({ rows }));
