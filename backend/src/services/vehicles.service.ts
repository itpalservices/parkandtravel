import { prisma } from "../lib/prisma";

/**
 * Vehicle brand / model / color lists (tables vehicle_brands, vehicle_models, vehicle_colors).
 * Bookings and saved cars store the ids (carBrandId / carModelId / carColorId); API responses keep
 * returning the names as carBrand / carModel / carColor, so display code works on names.
 *
 * Names are uppercase and unique (also enforced by the DB). OTHER is the guests' fallback: brand OTHER
 * has exactly one model, OTHER, and nothing can be added under it.
 */
export const OTHER = "OTHER";
export const VEHICLE_NAME_MAX_LENGTH = 100;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A 400-type error whose message can be shown to the user. */
export class VehicleValidationError extends Error {}

export interface VehicleListItem {
  id: string;
  name: string;
}
export interface VehicleBrandWithModels extends VehicleListItem {
  models: VehicleListItem[];
}
export interface VehicleLists {
  brands: VehicleBrandWithModels[];
  colors: VehicleListItem[];
}

/** Trim, collapse inner whitespace, uppercase. Returns null when nothing usable is left. */
export function normalizeVehicleName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.replace(/\s+/g, " ").trim().toUpperCase();
  return name ? name : null;
}

function requireName(value: unknown, label: string): string {
  const name = normalizeVehicleName(value);
  if (!name) throw new VehicleValidationError(`${label} name is required`);
  if (name.length > VEHICLE_NAME_MAX_LENGTH) {
    throw new VehicleValidationError(`${label} name must be at most ${VEHICLE_NAME_MAX_LENGTH} characters`);
  }
  return name;
}

/** Alphabetical, with OTHER always last. */
function byName(a: { name: string }, b: { name: string }): number {
  if (a.name === OTHER) return b.name === OTHER ? 0 : 1;
  if (b.name === OTHER) return -1;
  return a.name.localeCompare(b.name);
}

/** Everything the dropdowns need, in one call (the lists are small). */
export async function getVehicleLists(): Promise<VehicleLists> {
  const [brands, colors] = await Promise.all([
    prisma.vehicleBrand.findMany({
      select: { id: true, name: true, models: { select: { id: true, name: true } } },
    }),
    prisma.vehicleColor.findMany({ select: { id: true, name: true } }),
  ]);
  return {
    brands: brands.sort(byName).map((b) => ({ ...b, models: b.models.sort(byName) })),
    colors: colors.sort(byName),
  };
}

/** Adds a brand; when one with the same name already exists it is returned instead (created: false). */
export async function addVehicleBrand(rawName: unknown): Promise<{ item: VehicleListItem; created: boolean }> {
  const name = requireName(rawName, "Brand");
  const existing = await prisma.vehicleBrand.findUnique({ where: { name }, select: { id: true, name: true } });
  if (existing) return { item: existing, created: false };
  try {
    const item = await prisma.vehicleBrand.create({ data: { name }, select: { id: true, name: true } });
    return { item, created: true };
  } catch (err: any) {
    if (err?.code === "P2002") {
      const item = await prisma.vehicleBrand.findUniqueOrThrow({ where: { name }, select: { id: true, name: true } });
      return { item, created: false }; // added by someone else at the same moment
    }
    throw err;
  }
}

/** Adds a model under a brand (not under OTHER); an existing one with the same name is returned instead. */
export async function addVehicleModel(
  brandId: unknown,
  rawName: unknown,
): Promise<{ item: VehicleListItem; created: boolean }> {
  const name = requireName(rawName, "Model");
  if (typeof brandId !== "string" || !UUID_RE.test(brandId)) throw new VehicleValidationError("Invalid brand");
  const brand = await prisma.vehicleBrand.findUnique({ where: { id: brandId }, select: { name: true } });
  if (!brand) throw new VehicleValidationError("Brand not found");
  if (brand.name === OTHER) throw new VehicleValidationError(`Models cannot be added under ${OTHER}`);

  const where = { brandId_name: { brandId, name } };
  const existing = await prisma.vehicleModel.findUnique({ where, select: { id: true, name: true } });
  if (existing) return { item: existing, created: false };
  try {
    const item = await prisma.vehicleModel.create({ data: { brandId, name }, select: { id: true, name: true } });
    return { item, created: true };
  } catch (err: any) {
    if (err?.code === "P2002") {
      return { item: await prisma.vehicleModel.findUniqueOrThrow({ where, select: { id: true, name: true } }), created: false };
    }
    throw err;
  }
}

/** Adds a color; an existing one with the same name is returned instead. */
export async function addVehicleColor(rawName: unknown): Promise<{ item: VehicleListItem; created: boolean }> {
  const name = requireName(rawName, "Color");
  const existing = await prisma.vehicleColor.findUnique({ where: { name }, select: { id: true, name: true } });
  if (existing) return { item: existing, created: false };
  try {
    const item = await prisma.vehicleColor.create({ data: { name }, select: { id: true, name: true } });
    return { item, created: true };
  } catch (err: any) {
    if (err?.code === "P2002") {
      return { item: await prisma.vehicleColor.findUniqueOrThrow({ where: { name }, select: { id: true, name: true } }), created: false };
    }
    throw err;
  }
}

export interface VehicleIdsInput {
  brandId?: unknown;
  modelId?: unknown;
  colorId?: unknown;
}
export interface VehicleIds {
  carBrandId: string | null;
  carModelId: string | null;
  carColorId: string | null;
}
export interface VehicleRequirements {
  brand?: boolean;
  model?: boolean;
  color?: boolean;
}

function optionalId(value: unknown, label: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !UUID_RE.test(value)) throw new VehicleValidationError(`Invalid ${label}`);
  return value;
}

/**
 * Checks ids sent by a client: each one exists, the model belongs to the brand (no model without a
 * brand), and the required ones are present. Returns them ready to store.
 */
export async function validateVehicleIds(input: VehicleIdsInput, required: VehicleRequirements = {}): Promise<VehicleIds> {
  const carBrandId = optionalId(input.brandId, "car brand");
  const carModelId = optionalId(input.modelId, "car model");
  const carColorId = optionalId(input.colorId, "car color");

  if (required.brand && !carBrandId) throw new VehicleValidationError("Car brand is required");
  if (required.model && !carModelId) throw new VehicleValidationError("Car model is required");
  if (required.color && !carColorId) throw new VehicleValidationError("Car color is required");
  if (carModelId && !carBrandId) throw new VehicleValidationError("Choose the car brand before the model");

  const [brand, model, color] = await Promise.all([
    carBrandId ? prisma.vehicleBrand.findUnique({ where: { id: carBrandId }, select: { id: true } }) : null,
    carModelId ? prisma.vehicleModel.findUnique({ where: { id: carModelId }, select: { brandId: true } }) : null,
    carColorId ? prisma.vehicleColor.findUnique({ where: { id: carColorId }, select: { id: true } }) : null,
  ]);
  if (carBrandId && !brand) throw new VehicleValidationError("Car brand not found");
  if (carModelId && !model) throw new VehicleValidationError("Car model not found");
  if (carModelId && model!.brandId !== carBrandId) throw new VehicleValidationError("The car model does not belong to the chosen brand");
  if (carColorId && !color) throw new VehicleValidationError("Car color not found");

  return { carBrandId, carModelId, carColorId };
}

export interface VehicleNames {
  brand: string | null;
  model: string | null;
  color: string | null;
}

/** Names for ids (for emails, payment metadata...). Unknown or missing ids give null. */
export async function getVehicleNames(ids: Partial<VehicleIds>): Promise<VehicleNames> {
  const [brand, model, color] = await Promise.all([
    ids.carBrandId ? prisma.vehicleBrand.findUnique({ where: { id: ids.carBrandId }, select: { name: true } }) : null,
    ids.carModelId ? prisma.vehicleModel.findUnique({ where: { id: ids.carModelId }, select: { name: true } }) : null,
    ids.carColorId ? prisma.vehicleColor.findUnique({ where: { id: ids.carColorId }, select: { name: true } }) : null,
  ]);
  return { brand: brand?.name ?? null, model: model?.name ?? null, color: color?.name ?? null };
}

/**
 * Ids for old free-text values (guest payments started before the vehicle lists existed keep text in
 * pending_bookings.form_data). Exact name match only; anything not in the lists is dropped.
 */
export async function resolveLegacyVehicleText(brand: unknown, model: unknown, color: unknown): Promise<VehicleIds> {
  const brandName = normalizeVehicleName(brand);
  const modelName = normalizeVehicleName(model);
  const colorName = normalizeVehicleName(color);
  const b = brandName ? await prisma.vehicleBrand.findUnique({ where: { name: brandName }, select: { id: true } }) : null;
  const m =
    b && modelName
      ? await prisma.vehicleModel.findUnique({ where: { brandId_name: { brandId: b.id, name: modelName } }, select: { id: true } })
      : null;
  const c = colorName ? await prisma.vehicleColor.findUnique({ where: { name: colorName }, select: { id: true } }) : null;
  return { carBrandId: b?.id ?? null, carModelId: m?.id ?? null, carColorId: c?.id ?? null };
}

/**
 * Raw-SQL helpers. Use both together: `SELECT ${vehicleColumnsSql("b")} ... FROM bookings b ${vehicleJoinsSql("b")}`.
 * The columns keep the old names ("carBrand", "carModel", "carColor") plus the ids.
 * The join aliases are <alias>_vb / <alias>_vm / <alias>_vc so several tables can be joined in one query.
 */
export function vehicleColumnsSql(alias: string): string {
  return `${alias}_vb.name AS "carBrand", ${alias}_vm.name AS "carModel", ${alias}_vc.name AS "carColor",
      ${alias}."carBrandId", ${alias}."carModelId", ${alias}."carColorId"`;
}

export function vehicleJoinsSql(alias: string): string {
  return `LEFT JOIN vehicle_brands ${alias}_vb ON ${alias}_vb.id = ${alias}."carBrandId"
    LEFT JOIN vehicle_models ${alias}_vm ON ${alias}_vm.id = ${alias}."carModelId"
    LEFT JOIN vehicle_colors ${alias}_vc ON ${alias}_vc.id = ${alias}."carColorId"`;
}
