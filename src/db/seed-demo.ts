import { pool, withTransaction } from './pool';
import { loadDemoData, printDemoSummary } from './seed';

/**
 * Loads the demo data only when the movies table is empty (soft-deleted movies count as rows).
 * Never deletes anything, so it is safe in production and on every boot. Returns whether it seeded.
 */
export async function seedDemo(): Promise<boolean> {
  return withTransaction(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(727275)'); // two instances booting at once seed only once
    const { rowCount } = await c.query('SELECT 1 FROM movies LIMIT 1');
    if (rowCount) return false;
    await loadDemoData(c);
    return true;
  });
}

if (require.main === module) {
  seedDemo()
    .then(async (seeded) => {
      if (seeded) await printDemoSummary();
      else console.log('Movies already exist; demo data not loaded (nothing changed).');
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
