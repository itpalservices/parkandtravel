import { pool } from "../db";
import { normalizePlate } from "../lib/plate";
import { VehicleIds, vehicleColumnsSql, vehicleJoinsSql } from "./vehicles.service";

/** A customer's saved car. carBrand / carModel / carColor are the list names (null only for a few
 *  old cars whose values were junk before the vehicle lists existed). */
export interface Car {
  id: string;
  userId: string;
  carBrand: string | null;
  carModel: string | null;
  carColor: string | null;
  carBrandId: string | null;
  carModelId: string | null;
  carColorId: string | null;
  plateNo: string;
  createdAt: Date;
  updatedAt: Date;
}

const CAR_SELECT = `SELECT c.id, c."userId", ${vehicleColumnsSql("c")}, c."plateNo", c."createdAt", c."updatedAt"
     FROM cars c
     ${vehicleJoinsSql("c")}`;

export async function getCarsByUserId(userId: string): Promise<Car[]> {
  const result = await pool.query(`${CAR_SELECT} WHERE c."userId" = $1 ORDER BY c."createdAt" DESC`, [userId]);
  return result.rows;
}

export async function getCarById(id: string, userId: string): Promise<Car | null> {
  const result = await pool.query(`${CAR_SELECT} WHERE c.id = $1 AND c."userId" = $2`, [id, userId]);
  return result.rows[0] || null;
}

/** `vehicle` must come from validateVehicleIds. */
export async function createCar(userId: string, vehicle: VehicleIds, plateNo: string): Promise<Car> {
  const inserted = await pool.query(
    `INSERT INTO cars ("userId", "carBrandId", "carModelId", "carColorId", "plateNo")
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [userId, vehicle.carBrandId, vehicle.carModelId, vehicle.carColorId, normalizePlate(plateNo) ?? plateNo]
  );
  return (await getCarById(inserted.rows[0].id, userId))!;
}

/** `vehicle` must come from validateVehicleIds. */
export async function updateCar(id: string, userId: string, vehicle: VehicleIds, plateNo: string): Promise<Car | null> {
  const updated = await pool.query(
    `UPDATE cars
     SET "carBrandId" = $3, "carModelId" = $4, "carColorId" = $5, "plateNo" = $6, "updatedAt" = NOW()
     WHERE id = $1 AND "userId" = $2
     RETURNING id`,
    [id, userId, vehicle.carBrandId, vehicle.carModelId, vehicle.carColorId, normalizePlate(plateNo) ?? plateNo]
  );
  return updated.rowCount ? getCarById(id, userId) : null;
}

export async function deleteCar(id: string, userId: string): Promise<boolean> {
  const result = await pool.query(
    `DELETE FROM cars WHERE id = $1 AND "userId" = $2`,
    [id, userId]
  );
  return (result.rowCount ?? 0) > 0;
}
