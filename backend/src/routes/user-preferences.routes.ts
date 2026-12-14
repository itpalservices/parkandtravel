import { Router, Request, Response } from "express";
import { checkJwt } from "../middleware/auth.middleware";
import {
  getUserPreference,
  setUserPreference,
  deleteUserPreference,
  isValidPreferenceKey,
  isValidPreferenceValue,
} from "../services/user-preferences.service";

/**
 * The logged-in user's own UI preferences, e.g. the bookings table column layout.
 * Every route works only on the caller's preferences (the user id comes from the token).
 *
 *   GET    /api/preferences/:key   -> { success, data: value | null }
 *   PUT    /api/preferences/:key   body { value } -> { success }
 *   DELETE /api/preferences/:key   -> { success }
 */
const router = Router();

function resolveRequest(req: Request, res: Response): { userId: string; key: string } | null {
  const userId = req.authUser?.sub;
  if (!userId) {
    res.status(401).json({ error: "User not authenticated" });
    return null;
  }
  const { key } = req.params;
  if (!isValidPreferenceKey(key)) {
    res.status(400).json({ error: "Invalid preference key" });
    return null;
  }
  return { userId, key };
}

router.get("/:key", checkJwt, async (req: Request, res: Response) => {
  const target = resolveRequest(req, res);
  if (!target) return;
  try {
    const value = await getUserPreference(target.userId, target.key);
    res.json({ success: true, data: value });
  } catch (error: any) {
    console.error("Error reading user preference:", error.message);
    res.status(500).json({ error: "Failed to read preference" });
  }
});

router.put("/:key", checkJwt, async (req: Request, res: Response) => {
  const target = resolveRequest(req, res);
  if (!target) return;
  const value = req.body?.value;
  if (!isValidPreferenceValue(value)) {
    res.status(400).json({ error: "Invalid or too large preference value" });
    return;
  }
  try {
    await setUserPreference(target.userId, target.key, value);
    res.json({ success: true });
  } catch (error: any) {
    console.error("Error saving user preference:", error.message);
    res.status(500).json({ error: "Failed to save preference" });
  }
});

router.delete("/:key", checkJwt, async (req: Request, res: Response) => {
  const target = resolveRequest(req, res);
  if (!target) return;
  try {
    await deleteUserPreference(target.userId, target.key);
    res.json({ success: true });
  } catch (error: any) {
    console.error("Error deleting user preference:", error.message);
    res.status(500).json({ error: "Failed to delete preference" });
  }
});

export default router;
