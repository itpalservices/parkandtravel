/**
 * Writes prisma/migrations/20261215120000_add_vehicle_lookups/migration.sql from the reviewed mapping
 * in prisma/data/vehicle-mapping/vehicle-mapping.json.
 *
 *   npx ts-node src/scripts/generate-vehicle-lookup-migration.ts
 *
 * The migration (one transaction):
 *  1. creates vehicle_brands / vehicle_models / vehicle_colors and fills them with every value of the
 *     mapping, plus OTHER (brand OTHER has the single model OTHER) for guests;
 *  2. adds carBrandId / carModelId / carColorId to bookings and cars and converts the old text values;
 *  3. stops with an error, changing nothing, if a non-empty old value cannot be converted (e.g. typed in
 *     production after the mapping was reviewed): add it to the mapping, regenerate, and run again;
 *  4. drops the old carBrand / carModel / carColor text columns.
 * Run src/scripts/vehicle-lookup-dry-run.ts first: it executes the same SQL and rolls it back.
 */
import fs from 'fs';
import path from 'path';

interface VehicleRow {
  rawBrand: string;
  rawModel: string;
  brand: string | null;
  model: string | null;
}
interface ColorRow {
  rawColor: string;
  color: string | null;
}

export const OTHER = 'OTHER';
export const MIGRATION_NAME = '20261215120000_add_vehicle_lookups';

const root = path.resolve(__dirname, '../..');
const mapping = JSON.parse(
  fs.readFileSync(path.join(root, 'prisma/data/vehicle-mapping/vehicle-mapping.json'), 'utf8'),
) as { vehicle: VehicleRow[]; colors: ColorRow[] };

const lit = (v: string | null): string => (v === null ? 'NULL' : `'${v.replace(/'/g, "''")}'`);
const upper = (v: string | null): string | null => (v ? v.trim().toUpperCase() : null);

// Lists = every target value of the mapping, plus OTHER.
const brands = new Set<string>([OTHER]);
const models = new Map<string, Set<string>>([[OTHER, new Set([OTHER])]]);
for (const r of mapping.vehicle) {
  const b = upper(r.brand);
  const m = upper(r.model);
  if (!b) continue;
  brands.add(b);
  if (!models.has(b)) models.set(b, new Set());
  if (m) models.get(b)!.add(m);
}
const colors = new Set<string>([OTHER]);
for (const r of mapping.colors) if (upper(r.color)) colors.add(upper(r.color)!);

const sorted = (s: Iterable<string>) => [...s].sort((a, b) => a.localeCompare(b));
const values = (rows: string[]) => rows.join(',\n  ');

// Same normalization as the mapping's raw values: Greek look-alike capitals -> Latin, uppercase,
// whitespace collapsed and trimmed. Values with no letter/digit at all ("??", "") count as empty.
const NORM = (col: string) =>
  `btrim(regexp_replace(translate(upper(coalesce(${col}, '')), 'ΑΒΕΖΗΙΚΜΝΟΡΤΥΧ', 'ABEZHIKMNOPTYX'), '\\s+', ' ', 'g'))`;

function convert(table: 'bookings' | 'cars'): string {
  return `
-- ---------- ${table} ----------
ALTER TABLE "${table}" ADD COLUMN "carBrandId" UUID, ADD COLUMN "carModelId" UUID, ADD COLUMN "carColorId" UUID;

CREATE TEMP TABLE "_${table}_raw" AS
SELECT id, ${NORM('"carBrand"')} AS raw_brand, ${NORM('"carModel"')} AS raw_model, ${NORM('"carColor"')} AS raw_color
FROM "${table}";

-- a) the reviewed mapping (exact raw brand + raw model pair)
UPDATE "${table}" t
SET "carBrandId" = b.id, "carModelId" = m.id
FROM "_${table}_raw" r
JOIN "_vehicle_map" vm ON vm.raw_brand = r.raw_brand AND vm.raw_model = r.raw_model
JOIN vehicle_brands b ON b.name = vm.brand
LEFT JOIN vehicle_models m ON m.brand_id = b.id AND m.name = vm.model
WHERE t.id = r.id;

-- b) pairs not in the mapping (typed after the review): the brand as the mapping maps it elsewhere,
--    or a list brand with that exact name; then a list model with that exact name under it.
UPDATE "${table}" t
SET "carBrandId" = COALESCE(
  (SELECT b.id FROM vehicle_brands b WHERE b.name = (
     SELECT min(vm.brand) FROM "_vehicle_map" vm WHERE vm.raw_brand = r.raw_brand
     HAVING count(DISTINCT vm.brand) = 1 AND count(vm.brand) = count(*))),
  (SELECT b.id FROM vehicle_brands b WHERE b.name = r.raw_brand))
FROM "_${table}_raw" r
WHERE t.id = r.id
  AND NOT EXISTS (SELECT 1 FROM "_vehicle_map" vm WHERE vm.raw_brand = r.raw_brand AND vm.raw_model = r.raw_model);

UPDATE "${table}" t
SET "carModelId" = m.id
FROM "_${table}_raw" r
JOIN vehicle_models m ON m.name = r.raw_model
WHERE t.id = r.id AND m.brand_id = t."carBrandId" AND t."carModelId" IS NULL
  AND NOT EXISTS (SELECT 1 FROM "_vehicle_map" vm WHERE vm.raw_brand = r.raw_brand AND vm.raw_model = r.raw_model);

-- colors: the mapping, else a list color with that exact name
UPDATE "${table}" t
SET "carColorId" = c.id
FROM "_${table}_raw" r
JOIN vehicle_colors c ON c.name = COALESCE(
  (SELECT cm.color FROM "_color_map" cm WHERE cm.raw_color = r.raw_color),
  CASE WHEN NOT EXISTS (SELECT 1 FROM "_color_map" cm WHERE cm.raw_color = r.raw_color) THEN r.raw_color END)
WHERE t.id = r.id;

-- anything non-empty that is still not converted
INSERT INTO "_vehicle_unresolved" ("table", field, raw_value, raw_brand, row_count)
SELECT '${table}', 'brand', r.raw_brand, r.raw_brand, count(*) FROM "_${table}_raw" r JOIN "${table}" t ON t.id = r.id
WHERE t."carBrandId" IS NULL AND r.raw_brand ~ '[[:alnum:]]'
  AND NOT EXISTS (SELECT 1 FROM "_vehicle_map" vm WHERE vm.raw_brand = r.raw_brand AND vm.raw_model = r.raw_model)
GROUP BY r.raw_brand
UNION ALL
SELECT '${table}', 'model', r.raw_model, r.raw_brand, count(*) FROM "_${table}_raw" r JOIN "${table}" t ON t.id = r.id
WHERE t."carModelId" IS NULL AND r.raw_model ~ '[[:alnum:]]'
  AND NOT EXISTS (SELECT 1 FROM "_vehicle_map" vm WHERE vm.raw_brand = r.raw_brand AND vm.raw_model = r.raw_model)
GROUP BY r.raw_model, r.raw_brand
UNION ALL
SELECT '${table}', 'color', r.raw_color, NULL, count(*) FROM "_${table}_raw" r JOIN "${table}" t ON t.id = r.id
WHERE t."carColorId" IS NULL AND r.raw_color ~ '[[:alnum:]]'
  AND NOT EXISTS (SELECT 1 FROM "_color_map" cm WHERE cm.raw_color = r.raw_color)
GROUP BY r.raw_color;

ALTER TABLE "${table}"
  ADD CONSTRAINT "${table}_carBrandId_fkey" FOREIGN KEY ("carBrandId") REFERENCES "vehicle_brands"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "${table}_carModelId_fkey" FOREIGN KEY ("carModelId") REFERENCES "vehicle_models"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "${table}_carColorId_fkey" FOREIGN KEY ("carColorId") REFERENCES "vehicle_colors"("id") ON DELETE SET NULL ON UPDATE CASCADE;
`;
}

const sql = `-- Vehicle brand / model / color lists replace the free-text carBrand / carModel / carColor columns.
-- GENERATED by src/scripts/generate-vehicle-lookup-migration.ts from prisma/data/vehicle-mapping/vehicle-mapping.json.
-- Do not edit by hand: change the mapping and regenerate. Dry run: src/scripts/vehicle-lookup-dry-run.ts

-- ---------- lists ----------
CREATE TABLE "vehicle_brands" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(100) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "vehicle_brands_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "vehicle_brands_name_check" CHECK ("name" = upper(btrim("name")) AND "name" <> '')
);
CREATE UNIQUE INDEX "vehicle_brands_name_key" ON "vehicle_brands"("name");

CREATE TABLE "vehicle_models" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "brand_id" UUID NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "vehicle_models_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "vehicle_models_name_check" CHECK ("name" = upper(btrim("name")) AND "name" <> '')
);
CREATE UNIQUE INDEX "vehicle_models_brand_id_name_key" ON "vehicle_models"("brand_id", "name");
ALTER TABLE "vehicle_models" ADD CONSTRAINT "vehicle_models_brand_id_fkey"
  FOREIGN KEY ("brand_id") REFERENCES "vehicle_brands"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "vehicle_colors" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(100) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "vehicle_colors_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "vehicle_colors_name_check" CHECK ("name" = upper(btrim("name")) AND "name" <> '')
);
CREATE UNIQUE INDEX "vehicle_colors_name_key" ON "vehicle_colors"("name");

INSERT INTO "vehicle_brands" ("name") VALUES
  ${values(sorted(brands).map((b) => `(${lit(b)})`))};

INSERT INTO "vehicle_models" ("brand_id", "name")
SELECT b.id, v.model FROM (VALUES
  ${values(sorted(brands).flatMap((b) => sorted(models.get(b) ?? []).map((m) => `(${lit(b)}, ${lit(m)})`)))}
) AS v(brand, model)
JOIN "vehicle_brands" b ON b.name = v.brand;

INSERT INTO "vehicle_colors" ("name") VALUES
  ${values(sorted(colors).map((c) => `(${lit(c)})`))};

-- ---------- reviewed mapping (temporary) ----------
CREATE TEMP TABLE "_vehicle_map" (raw_brand TEXT NOT NULL, raw_model TEXT NOT NULL, brand TEXT, model TEXT);
INSERT INTO "_vehicle_map" VALUES
  ${values(mapping.vehicle.map((r) => `(${lit(r.rawBrand)}, ${lit(r.rawModel)}, ${lit(upper(r.brand))}, ${lit(upper(r.model))})`))};

CREATE TEMP TABLE "_color_map" (raw_color TEXT NOT NULL, color TEXT);
INSERT INTO "_color_map" VALUES
  ${values(mapping.colors.map((r) => `(${lit(r.rawColor)}, ${lit(upper(r.color))})`))};

CREATE TEMP TABLE "_vehicle_unresolved" ("table" TEXT, field TEXT, raw_value TEXT, raw_brand TEXT, row_count BIGINT);
${convert('bookings')}${convert('cars')}
-- ---------- stop if anything would be lost ----------
DO $$
BEGIN
  IF current_setting('vehicle_lookup.dry_run', true) IS DISTINCT FROM 'on'
     AND EXISTS (SELECT 1 FROM "_vehicle_unresolved") THEN
    RAISE EXCEPTION 'Vehicle values not in the reviewed mapping: %. Add them to prisma/data/vehicle-mapping/vehicle-mapping.json, regenerate this migration and deploy again (nothing was changed).',
      (SELECT string_agg(format('%s.%s "%s" (%s rows)', "table", field, raw_value, row_count), '; ') FROM "_vehicle_unresolved");
  END IF;
END $$;

-- (_vehicle_unresolved is kept until the session ends, for the dry-run report.)
DROP TABLE "_vehicle_map", "_color_map", "_bookings_raw", "_cars_raw";

-- ---------- old text columns ----------
ALTER TABLE "bookings" DROP COLUMN "carBrand", DROP COLUMN "carModel", DROP COLUMN "carColor";
ALTER TABLE "cars" DROP COLUMN "carBrand", DROP COLUMN "carModel", DROP COLUMN "carColor";
`;

const outDir = path.join(root, 'prisma/migrations', MIGRATION_NAME);
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'migration.sql'), sql);
console.log(
  `Wrote ${path.relative(root, path.join(outDir, 'migration.sql'))}: ${brands.size} brands, ` +
    `${[...models.values()].reduce((n, s) => n + s.size, 0)} models, ${colors.size} colors (incl. OTHER)`,
);
