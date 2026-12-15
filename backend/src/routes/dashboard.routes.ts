import { Router } from "express";
import { getDashboardStatsController, getCheckInsController, getCheckOutsController, getCardDetailsController, getPeriodStatsController } from "../controllers/dashboard.controller";
import { checkJwt } from "../middleware/auth.middleware";

const router = Router();

router.get("/stats", checkJwt, getDashboardStatsController);
router.get("/check-ins", checkJwt, getCheckInsController);
router.get("/check-outs", checkJwt, getCheckOutsController);
router.get("/period-stats", checkJwt, getPeriodStatsController);
router.get("/card-details", checkJwt, getCardDetailsController);

export default router;
