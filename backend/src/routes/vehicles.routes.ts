import { Router, Request, Response } from "express";
import { checkJwt } from "../middleware/auth.middleware";
import {
  addVehicleBrand,
  addVehicleColor,
  addVehicleModel,
  getVehicleLists,
  VehicleListItem,
  VehicleValidationError,
} from "../services/vehicles.service";

/**
 * Vehicle brand / model / color lists.
 *
 *   GET  /api/vehicles                       (public: the guest form needs it)
 *        -> { success, data: { brands: [{ id, name, models: [{ id, name }] }], colors: [{ id, name }] } }
 *   POST /api/vehicles/brands                body { name }  -> { success, data: { id, name }, created }
 *   POST /api/vehicles/brands/:id/models     body { name }  -> same
 *   POST /api/vehicles/colors                body { name }  -> same
 * Adding needs a logged-in user (guests cannot add; they pick OTHER). Names are stored uppercase;
 * adding a name that already exists returns the existing entry (created: false, status 200).
 */
const router = Router();

router.get("/", async (_req: Request, res: Response) => {
  try {
    res.json({ success: true, data: await getVehicleLists() });
  } catch (error: any) {
    console.error("Error fetching vehicle lists:", error.message);
    res.status(500).json({ error: "Failed to fetch vehicle lists" });
  }
});

async function handleAdd(
  res: Response,
  label: string,
  add: () => Promise<{ item: VehicleListItem; created: boolean }>,
): Promise<void> {
  try {
    const { item, created } = await add();
    res.status(created ? 201 : 200).json({ success: true, data: item, created });
  } catch (error: any) {
    if (error instanceof VehicleValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    console.error(`Error adding vehicle ${label}:`, error.message);
    res.status(500).json({ error: `Failed to add ${label}` });
  }
}

router.post("/brands", checkJwt, (req: Request, res: Response) => handleAdd(res, "brand", () => addVehicleBrand(req.body?.name)));
router.post("/brands/:id/models", checkJwt, (req: Request, res: Response) =>
  handleAdd(res, "model", () => addVehicleModel(req.params.id, req.body?.name)),
);
router.post("/colors", checkJwt, (req: Request, res: Response) => handleAdd(res, "color", () => addVehicleColor(req.body?.name)));

export default router;
