import { Router } from "express";
import { availability } from "../lib/founding";

const router = Router();

/**
 * What the public pages may say about the program. Numbers come from the database or not at
 * all: on failure this returns an error and the page shows no count.
 */
router.get("/availability", async (_req, res) => {
  try {
    const a = await availability();
    const status =
      a.status === "DRAFT" ? "NOT_OPEN"
      : a.status === "ACTIVE" && a.confirmed >= a.capacity ? "FULL"
      : a.status;
    res.set("Cache-Control", "no-store");
    res.json({ status, capacity: a.capacity, remaining: status === "ACTIVE" ? a.remaining : null });
  } catch (err: any) {
    console.error("Founding availability error:", err.message);
    res.status(503).json({ error: "Availability is unavailable right now." });
  }
});

export default router;
