import { Router } from "express";
import { requireAuth } from "../lib/auth";
import { getEntitlements } from "../lib/entitlements";

const router = Router();

// What the signed-in person's organization and role unlock. The UI uses this to decide what
// to show; the API enforces the same rules itself.
router.get("/", requireAuth, async (req, res) => {
  try {
    const user = (req as any).user;
    const { plan, enterprise } = await getEntitlements(user.companyId);
    res.json({
      plan,
      enterprise,
      financeAccess: user.financeAccess === true,
      memberAccess: user.memberAccess === true,
      pastoralAccess: user.pastoralAccess === true,
      hidesGivers: enterprise && user.financeAccess !== true,
    });
  } catch (error) {
    console.error("entitlements error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
