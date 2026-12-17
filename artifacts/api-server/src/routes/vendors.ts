import { Router } from "express";
import { db, pool, vendors } from "@workspace/db";
import { eq, and } from "drizzle-orm";
import { requireAuth, requireAdmin, type AuthUser } from "../lib/auth";
import { requireFinanceAccess } from "../lib/entitlements";
import { logAudit } from "../lib/audit";
import { decryptSecret, encryptSecret } from "../lib/secretBox";
import { maskStoredTaxId } from "../lib/taxId";
import { toIsoString } from "../lib/safeIso";

const router = Router();

const MAX_TAX_ID_LENGTH = 64;

/** A vendor as the browser may see it: never the tax ID itself, and the masked form only with finance access. */
function serializeVendor(v: typeof vendors.$inferSelect, user: AuthUser) {
  const { taxId, ...rest } = v;
  return {
    ...rest,
    hasTaxId: Boolean(taxId),
    taxIdMasked: user.financeAccess ? maskStoredTaxId(taxId) : null,
    createdAt: toIsoString(v.createdAt),
    updatedAt: toIsoString(v.updatedAt),
  };
}

/**
 * Validates a tax ID supplied in a request body. Blank means "not supplied", so an ordinary
 * vendor edit by someone who can't see the tax ID never clears it.
 */
function readTaxIdInput(raw: unknown, user: AuthUser):
  | { ok: true; value: string | undefined }
  | { ok: false; status: number; error: string } {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return { ok: true, value: undefined };
  if (typeof raw !== "string" || raw.length > MAX_TAX_ID_LENGTH || raw.includes("•")) {
    return { ok: false, status: 400, error: "That tax ID is not valid." };
  }
  if (!user.financeAccess) {
    return { ok: false, status: 403, error: "Adding or changing a tax ID requires finance access. Ask a Primary Admin to grant it." };
  }
  return { ok: true, value: encryptSecret(raw.trim()) };
}

router.get("/", requireAuth, async (req, res) => {
  try {
    const user = (req as any).user as AuthUser;
    const all = await db.select().from(vendors).where(eq(vendors.companyId, user.companyId)).orderBy(vendors.name);
    res.json(all.map((v) => serializeVendor(v, user)));
  } catch (error) {
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/:id/tax-id", requireAuth, requireFinanceAccess, async (req, res) => {
  try {
    const user = (req as any).user as AuthUser;
    const [vendor] = await db.select().from(vendors)
      .where(and(eq(vendors.id, req.params.id), eq(vendors.companyId, user.companyId)));
    if (!vendor) return void res.status(404).json({ error: "Not found" });
    if (!vendor.taxId) return void res.status(404).json({ error: "This vendor has no tax ID on file." });

    let value: string;
    try {
      value = decryptSecret(vendor.taxId);
    } catch (err) {
      console.error("Tax ID decrypt failed:", (err as Error).message);
      return void res.status(503).json({ error: "This tax ID can't be read right now. Contact support." });
    }

    logAudit({
      req,
      companyId: user.companyId,
      userId: user.id,
      userEmail: user.email,
      userName: user.name,
      action: "VIEW_TAX_ID",
      entityType: "VENDOR",
      entityId: vendor.id,
      description: `Viewed the tax ID for vendor "${vendor.name}"`,
    });

    res.set("Cache-Control", "no-store");
    res.json({ value });
  } catch (error) {
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/", requireAuth, requireAdmin, async (req, res) => {
  try {
    const user = (req as any).user as AuthUser;
    const { name, email, phone, address, taxId, isActive } = req.body ?? {};
    if (!name) return void res.status(400).json({ error: "Name is required" });
    const tax = readTaxIdInput(taxId, user);
    if (!tax.ok) return void res.status(tax.status).json({ error: tax.error });

    const [created] = await db.insert(vendors).values({
      companyId: user.companyId,
      name,
      email: email || null,
      phone: phone || null,
      address: address || null,
      taxId: tax.value ?? null,
      isActive: isActive !== false,
    }).returning();

    res.status(201).json(serializeVendor(created, user));
  } catch (error) {
    res.status(500).json({ error: "Internal server error" });
  }
});

router.put("/:id", requireAuth, requireAdmin, async (req, res) => {
  try {
    const user = (req as any).user as AuthUser;
    const { name, email, phone, address, taxId, isActive } = req.body ?? {};
    const tax = readTaxIdInput(taxId, user);
    if (!tax.ok) return void res.status(tax.status).json({ error: tax.error });

    const [updated] = await db.update(vendors).set({
      name,
      email: email || null,
      phone: phone || null,
      address: address || null,
      ...(tax.value !== undefined ? { taxId: tax.value } : {}),
      isActive,
      updatedAt: new Date(),
    }).where(and(eq(vendors.id, req.params.id), eq(vendors.companyId, user.companyId))).returning();

    if (!updated) return void res.status(404).json({ error: "Not found" });
    res.json(serializeVendor(updated, user));
  } catch (error) {
    res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/:id", requireAuth, requireAdmin, async (req, res) => {
  try {
    const { companyId } = (req as any).user;
    try {
      const { rowCount } = await pool.query(
        `SELECT 1 FROM vendor_w9s WHERE vendor_id = $1 AND company_id = $2 LIMIT 1`,
        [req.params.id, companyId],
      );
      if (rowCount) {
        return void res.status(409).json({
          error: "This vendor has a W-9 on file. Someone with finance access needs to delete the W-9 first, or you can keep the vendor.",
        });
      }
    } catch (err) {
      // 42P01: the W-9 table doesn't exist, so there is nothing to protect.
      if ((err as { code?: string }).code !== "42P01") throw err;
    }
    await db.delete(vendors).where(and(eq(vendors.id, req.params.id), eq(vendors.companyId, companyId)));
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
