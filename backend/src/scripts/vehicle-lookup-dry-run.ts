/**
 * Runs the vehicle lookup migration inside a transaction, prints what it would do, then ROLLS BACK:
 * nothing in the database changes. Run it against a copy of production (or production itself)
 * before deploying, and again whenever the mapping changes.
 *
 *   npx ts-node src/scripts/generate-vehicle-lookup-migration.ts   (after editing the mapping)
 *   npx ts-node src/scripts/vehicle-lookup-dry-run.ts
 *
 * Uses DATABASE_URL from .env. Exit code 1 when there are values the migration could not convert
 * (the real migration would stop on them).
 */
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { Client } from 'pg';

const MIGRATION_NAME = '20261215120000_add_vehicle_lookups';

async function main(): Promise<void> {
  const sqlPath = path.resolve(__dirname, '../../prisma/migrations', MIGRATION_NAME, 'migration.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();

  let unresolved = 0;
  try {
    await client.query('BEGIN');
    // Already applied? Then there is nothing to dry-run.
    const applied = await client.query(
      `SELECT 1 FROM information_schema.tables WHERE table_name = 'vehicle_brands'`,
    );
    if (applied.rowCount) {
      console.log('vehicle_brands already exists: the migration has been applied to this database.');
      return;
    }

    const before = await client.query(`
      SELECT 'bookings' AS t, count(*) AS total,
             count(*) FILTER (WHERE "carBrand" ~ '[[:alnum:]]') AS brand,
             count(*) FILTER (WHERE "carModel" ~ '[[:alnum:]]') AS model,
             count(*) FILTER (WHERE "carColor" ~ '[[:alnum:]]') AS color FROM bookings
      UNION ALL
      SELECT 'cars', count(*),
             count(*) FILTER (WHERE "carBrand" ~ '[[:alnum:]]'),
             count(*) FILTER (WHERE "carModel" ~ '[[:alnum:]]'),
             count(*) FILTER (WHERE "carColor" ~ '[[:alnum:]]') FROM cars`);

    await client.query(`SET LOCAL vehicle_lookup.dry_run = 'on'`);
    await client.query(sql);

    const lists = await client.query(`
      SELECT (SELECT count(*) FROM vehicle_brands) AS brands,
             (SELECT count(*) FROM vehicle_models) AS models,
             (SELECT count(*) FROM vehicle_colors) AS colors`);
    const after = await client.query(`
      SELECT 'bookings' AS t, count(*) AS total, count("carBrandId") AS brand, count("carModelId") AS model,
             count("carColorId") AS color FROM bookings
      UNION ALL
      SELECT 'cars', count(*), count("carBrandId"), count("carModelId"), count("carColorId") FROM cars`);
    const problems = await client.query(
      `SELECT "table", field, raw_value, raw_brand, row_count FROM "_vehicle_unresolved" ORDER BY 1, 2, 3`,
    );
    unresolved = problems.rowCount ?? 0;

    console.log('\nLists that would be created:', lists.rows[0]);
    console.log('\nValues with text before  ->  values converted to a list item after:');
    for (const b of before.rows) {
      const a = after.rows.find((r) => r.t === b.t)!;
      console.log(
        `  ${b.t.padEnd(9)} ${String(b.total).padStart(5)} rows | brand ${b.brand} -> ${a.brand} | ` +
          `model ${b.model} -> ${a.model} | color ${b.color} -> ${a.color}`,
      );
    }
    console.log('  (Fewer after = values the reviewed mapping turns into "no value", e.g. "??", TEST, a model that repeated the brand.)');

    if (unresolved) {
      console.log(`\nNOT IN THE MAPPING (${unresolved}) - the real migration would stop on these:`);
      for (const p of problems.rows) {
        console.log(`  ${p.table}.${p.field}: "${p.raw_value}"${p.field === 'model' ? ` (brand "${p.raw_brand}")` : ''} x${p.row_count}`);
      }
    } else {
      console.log('\nEvery value is covered by the mapping: the migration would succeed.');
    }
  } finally {
    await client.query('ROLLBACK');
    await client.end();
    console.log('\nRolled back: the database was not changed.');
  }
  if (unresolved) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
