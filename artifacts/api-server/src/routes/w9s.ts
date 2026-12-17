import { Router, type Request, type Response } from "express";
import { pool } from "@workspace/db";
import { requireAuth, type AuthUser } from "../lib/auth";
import { requireEnterprise, requireFinanceAccess } from "../lib/entitlements";
import { logAudit } from "../lib/audit";
import { decryptSecret, encryptSecret, isEncrypted, isEncryptionConfigured } from "../lib/secretBox";

/**
 * W-9 forms on file for vendors.
 *
 * Every route requires finance access. Adding or editing a W-9 is an Enterprise feature;
 * reading and removing one is not, so an organization that changes plans keeps control of
 * documents it already stored.
 *
 * The scanned form is encrypted before it reaches the database and is only returned by
 * GET /:id/file, which is audited. The taxpayer ID number is not stored here: it lives in
 * the vendor's existing (encrypted) tax ID field, so there is one copy of it.
 */

const router = Router();

const MAX_FILE_BYTES = 10 * 1024 * 1024;

const TAX_CLASSIFICATIONS = new Set([
  "INDIVIDUAL", "C_CORP", "S_CORP", "PARTNERSHIP", "TRUST_ESTATE",
  "LLC_C", "LLC_S", "LLC_P", "OTHER",
]);
const TIN_TYPES = new Set(["SSN", "EIN"]);

/** The file type is decided from the file's contents, never from what the browser says it is. */
function detectFileType(b: Buffer): string | null {
  const ascii = (start: number, end: number) => b.subarray(start, end).toString("latin1");
  if (ascii(0, 5) === "%PDF-") return "application/pdf";
  if (b.length > 8 && b[0] === 0x89 && ascii(1, 4) === "PNG") return "image/png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(4, 8) === "ftyp" && ["heic", "heix", "heif", "mif1", "msf1"].includes(ascii(8, 12))) return "image/heic";
  return null;
}

class BadInput extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

interface W9Details {
  legalName: string;
  businessName: string | null;
  taxClassification: string;
  tinType: string | null;
  street: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  signedDate: string | null;
}

function text(value: unknown, label: string, max = 200): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new BadInput(`${label} is not valid.`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new BadInput(`${label} is too long.`);
  return trimmed || null;
}

function readDetails(body: any): W9Details {
  const legalName = text(body.legalName, "Name");
  if (!legalName) throw new BadInput("Enter the name from line 1 of the W-9.");

  const taxClassification = text(body.taxClassification, "Tax classification");
  if (!taxClassification || !TAX_CLASSIFICATIONS.has(taxClassification)) {
    throw new BadInput("Choose the tax classification checked on the W-9.");
  }

  const tinType = text(body.tinType, "Tax ID type");
  if (tinType && !TIN_TYPES.has(tinType)) throw new BadInput("Tax ID type must be SSN or EIN.");

  const signedDate = text(body.signedDate, "Date signed");
  if (signedDate) {
    const parsed = new Date(`${signedDate}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(signedDate) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== signedDate) {
      throw new BadInput("Date signed is not a valid date.");
    }
    // A day of slack, so "today" is accepted in every US time zone.
    if (parsed.getTime() > Date.now() + 86_400_000) throw new BadInput("Date signed can't be in the future.");
  }

  return {
    legalName,
    businessName: text(body.businessName, "Business name"),
    taxClassification,
    tinType,
    street: text(body.street, "Street address"),
    city: text(body.city, "City", 100),
    state: text(body.state, "State", 50),
    zip: text(body.zip, "ZIP code", 20),
    signedDate,
  };
}

/** Nine digits, with or without the usual dashes. Blank means "leave the vendor's tax ID alone". */
function readTin(value: unknown): string | null {
  const raw = text(value, "Tax ID", 32);
  if (!raw) return null;
  if (!/^[\d\s-]+$/.test(raw) || raw.replace(/\D/g, "").length !== 9) {
    throw new BadInput("An SSN or EIN has nine digits.");
  }
  return raw;
}

const COLUMNS = `
  id, vendor_id AS "vendorId", file_name AS "fileName", mime_type AS "mimeType", file_size AS "fileSize",
  legal_name AS "legalName", business_name AS "businessName", tax_classification AS "taxClassification",
  tin_type AS "tinType", street, city, state, zip, to_char(signed_date, 'YYYY-MM-DD') AS "signedDate",
  uploaded_by_name AS "uploadedByName", created_at AS "createdAt"`;

async function findVendor(vendorId: string, companyId: string): Promise<{ id: string; name: string } | null> {
  const { rows } = await pool.query(
    `SELECT id, name FROM vendors WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [vendorId, companyId],
  );
  return rows[0] ?? null;
}

function userOf(req: Request<any>): AuthUser {
  return (req as any).user as AuthUser;
}

function audit(req: Request<any>, action: "CREATE" | "UPDATE" | "DELETE" | "VIEW_W9", id: string, description: string): void {
  const user = userOf(req);
  logAudit({
    req,
    companyId: user.companyId,
    userId: user.id,
    userEmail: user.email,
    userName: user.name,
    action,
    entityType: "W9",
    entityId: id,
    description,
  });
}

function fail(res: Response, err: unknown, what: string): void {
  if (err instanceof BadInput) return void res.status(err.status).json({ error: err.message });
  // Deliberately not logging the error object: a database error can quote the values in the query.
  console.error(`[w9] ${what} failed:`, (err as Error).message);
  res.status(500).json({ error: "Internal server error" });
}

router.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

/** The current (most recently added) W-9 for each vendor that has one. */
router.get("/", requireAuth, requireFinanceAccess, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT ON (vendor_id) ${COLUMNS}
         FROM vendor_w9s
        WHERE company_id = $1
        ORDER BY vendor_id, created_at DESC, id DESC`,
      [userOf(req).companyId],
    );
    res.json(rows);
  } catch (err) {
    fail(res, err, "list");
  }
});

router.get("/vendor/:vendorId", requireAuth, requireFinanceAccess, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT ${COLUMNS}
         FROM vendor_w9s
        WHERE company_id = $1 AND vendor_id = $2
        ORDER BY created_at DESC, id DESC`,
      [userOf(req).companyId, req.params.vendorId],
    );
    res.json(rows);
  } catch (err) {
    fail(res, err, "history");
  }
});

router.post("/vendor/:vendorId", requireAuth, requireFinanceAccess, requireEnterprise, async (req, res) => {
  try {
    const user = userOf(req);
    if (!isEncryptionConfigured()) {
      console.error("[w9] Upload refused: APP_ENCRYPTION_KEY is not set.");
      throw new BadInput("W-9 storage isn't switched on yet, so nothing was saved. Contact MissionLedger support.", 503);
    }

    const body = req.body ?? {};
    const details = readDetails(body);
    const tin = readTin(body.tin);
    if (tin && !details.tinType) throw new BadInput("Choose whether the tax ID is an SSN or an EIN.");

    const fileName = text(body.fileName, "File name", 255);
    const fileData = body.fileData;
    if (!fileName || typeof fileData !== "string" || !fileData.startsWith("data:")) {
      throw new BadInput("Choose the W-9 file to upload.");
    }
    const comma = fileData.indexOf(",");
    if (comma === -1 || !fileData.slice(0, comma).endsWith(";base64")) throw new BadInput("That file could not be read.");
    const bytes = Buffer.from(fileData.slice(comma + 1), "base64");
    if (bytes.length === 0) throw new BadInput("That file is empty.");
    if (bytes.length > MAX_FILE_BYTES) throw new BadInput("That file is over 10 MB. Try a smaller scan.", 413);
    const mimeType = detectFileType(bytes);
    if (!mimeType) throw new BadInput("Upload the W-9 as a PDF or a photo (JPG, PNG, HEIC or WebP).", 415);

    const vendor = await findVendor(req.params.vendorId, user.companyId);
    if (!vendor) throw new BadInput("Vendor not found.", 404);

    const encryptedFile = encryptSecret(bytes.toString("base64"), { required: true });
    const encryptedTin = tin ? encryptSecret(tin, { required: true }) : null;

    // The form and the tax ID from it are saved together or not at all.
    const client = await pool.connect();
    let created;
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `INSERT INTO vendor_w9s
           (company_id, vendor_id, file_name, mime_type, file_size, file_data,
            legal_name, business_name, tax_classification, tin_type, street, city, state, zip, signed_date,
            uploaded_by, uploaded_by_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         RETURNING ${COLUMNS}`,
        [
          user.companyId, vendor.id, fileName, mimeType, bytes.length, encryptedFile,
          details.legalName, details.businessName, details.taxClassification, details.tinType,
          details.street, details.city, details.state, details.zip, details.signedDate,
          user.email, user.name,
        ],
      );
      created = rows[0];
      if (encryptedTin) {
        await client.query(
          `UPDATE vendors SET tax_id = $1, updated_at = NOW() WHERE id = $2 AND company_id = $3`,
          [encryptedTin, vendor.id, user.companyId],
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    audit(req, "CREATE", created.id, `Added a W-9 for vendor "${vendor.name}"${tin ? " and set the vendor's tax ID" : ""}`);
    res.status(201).json(created);
  } catch (err) {
    fail(res, err, "upload");
  }
});

/** Correct the details typed in from the form. The stored file itself is never changed. */
router.patch("/:id", requireAuth, requireFinanceAccess, requireEnterprise, async (req, res) => {
  try {
    const user = userOf(req);
    const body = req.body ?? {};
    const details = readDetails(body);
    const tin = readTin(body.tin);
    if (tin && !details.tinType) throw new BadInput("Choose whether the tax ID is an SSN or an EIN.");
    if (tin && !isEncryptionConfigured()) throw new BadInput("W-9 storage isn't switched on yet, so nothing was saved. Contact MissionLedger support.", 503);
    const encryptedTin = tin ? encryptSecret(tin, { required: true }) : null;

    const client = await pool.connect();
    let updated;
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `UPDATE vendor_w9s
            SET legal_name = $3, business_name = $4, tax_classification = $5, tin_type = $6,
                street = $7, city = $8, state = $9, zip = $10, signed_date = $11
          WHERE id = $1 AND company_id = $2
          RETURNING ${COLUMNS}`,
        [
          req.params.id, user.companyId, details.legalName, details.businessName, details.taxClassification,
          details.tinType, details.street, details.city, details.state, details.zip, details.signedDate,
        ],
      );
      updated = rows[0];
      if (!updated) throw new BadInput("W-9 not found.", 404);
      if (encryptedTin) {
        await client.query(
          `UPDATE vendors SET tax_id = $1, updated_at = NOW() WHERE id = $2 AND company_id = $3`,
          [encryptedTin, updated.vendorId, user.companyId],
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    audit(req, "UPDATE", updated.id, `Edited the W-9 details for "${updated.legalName}"${tin ? " and set the vendor's tax ID" : ""}`);
    res.json(updated);
  } catch (err) {
    fail(res, err, "edit");
  }
});

router.get("/:id/file", requireAuth, requireFinanceAccess, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT file_name, mime_type, file_data, legal_name FROM vendor_w9s WHERE id = $1 AND company_id = $2 LIMIT 1`,
      [req.params.id, userOf(req).companyId],
    );
    const row = rows[0];
    if (!row) throw new BadInput("W-9 not found.", 404);

    let bytes: Buffer;
    try {
      if (!isEncrypted(row.file_data)) throw new Error("stored file is not encrypted");
      bytes = Buffer.from(decryptSecret(row.file_data), "base64");
    } catch (err) {
      console.error(`[w9] Could not decrypt W-9 ${req.params.id}:`, (err as Error).message);
      throw new BadInput("This W-9 can't be opened right now. Contact MissionLedger support.", 503);
    }

    audit(req, "VIEW_W9", req.params.id, `Downloaded the W-9 for "${row.legal_name}"`);

    const name = String(row.file_name);
    const asciiName = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "");
    res.set({
      "Content-Type": row.mime_type,
      "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      "X-Content-Type-Options": "nosniff",
    });
    res.send(bytes);
  } catch (err) {
    fail(res, err, "download");
  }
});

router.delete("/:id", requireAuth, requireFinanceAccess, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `DELETE FROM vendor_w9s WHERE id = $1 AND company_id = $2 RETURNING legal_name`,
      [req.params.id, userOf(req).companyId],
    );
    if (!rows[0]) throw new BadInput("W-9 not found.", 404);
    audit(req, "DELETE", req.params.id, `Deleted the W-9 for "${rows[0].legal_name}"`);
    res.json({ success: true });
  } catch (err) {
    fail(res, err, "delete");
  }
});

export default router;
