import { Router, Request, Response } from "express";
import { checkJwt, getUserRole } from "../middleware/auth.middleware";
import { validateVehicleIds, VehicleValidationError } from "../services/vehicles.service";
import { getCarsByUserId, getCarById, createCar, updateCar, deleteCar } from "../services/cars.service";

const router = Router();

router.get("/", checkJwt, async (req: Request, res: Response) => {
  try {
    const auth = (req as any).auth;
    const userId = auth?.payload?.sub;
    const role = getUserRole(auth);

    if (!userId) {
      res.status(401).json({ error: "User not authenticated" });
      return;
    }

    const targetUserId = (role === "admin" || role === "driver") && req.query.userId
      ? req.query.userId as string
      : role === "user"
        ? userId
        : null;

    if (!targetUserId) {
      res.status(400).json({ error: "userId parameter required for admin/driver" });
      return;
    }

    const cars = await getCarsByUserId(targetUserId);
    res.json({ success: true, data: cars });
  } catch (error: any) {
    console.error("Error fetching cars:", error.message);
    res.status(500).json({ error: "Failed to fetch cars" });
  }
});

router.get("/:id", checkJwt, async (req: Request, res: Response) => {
  try {
    const auth = (req as any).auth;
    const userId = auth?.payload?.sub;
    const role = getUserRole(auth);
    const { id } = req.params;

    if (!userId) {
      res.status(401).json({ error: "User not authenticated" });
      return;
    }

    if (role !== "user") {
      res.status(403).json({ error: "Only regular users can access cars" });
      return;
    }

    const car = await getCarById(id, userId);
    if (!car) {
      res.status(404).json({ error: "Car not found" });
      return;
    }

    res.json({ success: true, data: car });
  } catch (error: any) {
    console.error("Error fetching car:", error.message);
    res.status(500).json({ error: "Failed to fetch car" });
  }
});

router.post("/", checkJwt, async (req: Request, res: Response) => {
  try {
    const auth = (req as any).auth;
    const userId = auth?.payload?.sub;
    const role = getUserRole(auth);

    if (!userId) {
      res.status(401).json({ error: "User not authenticated" });
      return;
    }

    const targetUserId = (role === "admin" || role === "driver") && req.body.userId
      ? req.body.userId
      : role === "user"
        ? userId
        : null;

    if (!targetUserId) {
      res.status(403).json({ error: "Cannot create car without target user" });
      return;
    }

    const { carBrandId, carModelId, carColorId, plateNo } = req.body;

    if (!carBrandId || !carModelId || !carColorId || !plateNo) {
      res.status(400).json({ error: "All fields are required" });
      return;
    }
    const vehicle = await validateVehicleIds(
      { brandId: carBrandId, modelId: carModelId, colorId: carColorId },
      { brand: true, model: true, color: true },
    );

    const car = await createCar(targetUserId, vehicle, plateNo);
    res.status(201).json({ success: true, data: car });
  } catch (error: any) {
    if (error instanceof VehicleValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    console.error("Error creating car:", error.message);
    res.status(500).json({ error: "Failed to create car" });
  }
});

router.put("/:id", checkJwt, async (req: Request, res: Response) => {
  try {
    const auth = (req as any).auth;
    const userId = auth?.payload?.sub;
    const role = getUserRole(auth);
    const { id } = req.params;

    if (!userId) {
      res.status(401).json({ error: "User not authenticated" });
      return;
    }

    if (role !== "user") {
      res.status(403).json({ error: "Only regular users can manage cars" });
      return;
    }

    const { carBrandId, carModelId, carColorId, plateNo } = req.body;

    if (!carBrandId || !carModelId || !carColorId || !plateNo) {
      res.status(400).json({ error: "All fields are required" });
      return;
    }
    const vehicle = await validateVehicleIds(
      { brandId: carBrandId, modelId: carModelId, colorId: carColorId },
      { brand: true, model: true, color: true },
    );

    const car = await updateCar(id, userId, vehicle, plateNo);
    if (!car) {
      res.status(404).json({ error: "Car not found" });
      return;
    }

    res.json({ success: true, data: car });
  } catch (error: any) {
    if (error instanceof VehicleValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    console.error("Error updating car:", error.message);
    res.status(500).json({ error: "Failed to update car" });
  }
});

router.delete("/:id", checkJwt, async (req: Request, res: Response) => {
  try {
    const auth = (req as any).auth;
    const userId = auth?.payload?.sub;
    const role = getUserRole(auth);
    const { id } = req.params;

    if (!userId) {
      res.status(401).json({ error: "User not authenticated" });
      return;
    }

    if (role !== "user") {
      res.status(403).json({ error: "Only regular users can manage cars" });
      return;
    }

    const deleted = await deleteCar(id, userId);
    if (!deleted) {
      res.status(404).json({ error: "Car not found" });
      return;
    }

    res.json({ success: true, message: "Car deleted successfully" });
  } catch (error: any) {
    console.error("Error deleting car:", error.message);
    res.status(500).json({ error: "Failed to delete car" });
  }
});

export default router;
