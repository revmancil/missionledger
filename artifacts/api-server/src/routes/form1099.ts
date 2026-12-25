import { Router, type Request, type Response } from "express";
import { pool } from "@workspace/db";
import { requireAuth, type AuthUser } from "../lib/auth";
import { requireEnterprise, requireFinanceAccess } from "../lib/entitlements";
import { logAudit } from "../lib/audit";
import { maskStoredTaxId } from "../lib/taxId";
import {
  buildReport,
  nameKey,
  thresholdFor,
  EXCLUSION_REASONS,
  SOURCES,
  TREATMENTS,
  type ExclusionInput,
  type PayeeRuleInput,
  type PaymentInput,
  type Treatment,
  type VendorInput,
} from "../lib/form1099";

/**
 * Who needs a 1099. Enterprise feature, finance access required.
 *
 * Nothing here changes a transaction, expense or bill. Matching a payee to a vendor, leaving a
 * payment out, and marking a vendor as not needing a 1099 are stored separately and can be undone.
 */

const router = Router();

/** First year the list can be run for. */
const FIRST_YEAR = 2025;

function userOf(req: Request<any>): AuthUser {
  return (req as any).user as AuthUser;
}

function audit(req: Request<any>, vendorId: string | null, description: string): void {
  const user = userOf(req);
  logAudit({
    req,
    companyId: user.companyId,
    userId: user.id,
    userEmail: user.email,
    userName: user.name,
    action: "UPDATE",
    entityType: "VENDOR",
    entityId: vendorId,
    description,
  });
}

class BadInput extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

function fail(res: Response, err: unknown, what: string): void {
  if (err instanceof BadInput) return void res.status(err.status).json({ error: err.message });
  console.error(`[1099] ${what} failed:`, (err as Error).message);
  res.status(500).json({ error: "Internal server error" });
}

async function vendorName(vendorId: unknown, companyId: string): Promise<string> {
  if (typeof vendorId !== "string" || !vendorId) throw new BadInput("Choose a vendor.");
  const { rows } = await pool.query(
    `SELECT name FROM vendors WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [vendorId, companyId],
  );
  if (!rows[0]) throw new BadInput("Vendor not found.", 404);
  return rows[0].name as string;
}

async function loadVendors(companyId: string) {
  const { rows } = await pool.query(
    `SELECT v.id, v.name, v.tax_id, s.treatment, w.tax_classification
       FROM vendors v
       LEFT JOIN vendor_1099_settings s ON s.company_id::text = v.company_id::text AND s.vendor_id::text = v.id::text
       LEFT JOIN LATERAL (
         SELECT tax_classification FROM vendor_w9s
          WHERE company_id::text = v.company_id::text AND vendor_id::text = v.id::text
          ORDER BY created_at DESC, id DESC
          LIMIT 1
       ) w ON TRUE
      WHERE v.company_id = $1
      ORDER BY v.name`,
    [companyId],
  );
  const inputs: VendorInput[] = rows.map((r) => ({
    id: r.id,
    name: r.name,
    treatment: (r.treatment ?? "AUTO") as Treatment,
    w9Classification: r.tax_classification ?? null,
    hasTaxId: Boolean(r.tax_id),
  }));
  const masked = new Map<string, string | null>(rows.map((r) => [r.id, maskStoredTaxId(r.tax_id)]));
  return { inputs, masked };
}

// Tables on the live database don't all store IDs as the same type (text in some, uuid in
// others), and Postgres won't compare the two. So IDs from different tables are compared as text.
async function loadPayments(companyId: string, year: number): Promise<PaymentInput[]> {
  const range = [companyId, `${year}-01-01`, `${year + 1}-01-01`];

  // Bank register: money out, one row per payment or per split line. Voided payments and both
  // legs of a transfer between the organization's own accounts are not payments to anyone.
  // A check counts on the day it was written, when that is known, not the day it cleared.
  // LEAST skips a NULL, so rows without a written date keep their own.
  const counted = "LEAST(t.check_written_date, t.date::date)";
  const register = pool.query(
    `SELECT t.id, to_char(${counted}, 'YYYY-MM-DD') AS date, to_char(t.date, 'YYYY-MM-DD') AS cleared,
            t.payee, t.check_number, t.import_line_kind,
            COALESCE(s.amount, t.amount)::float8 AS amount,
            COALESCE(s.vendor_id::text, t.vendor_id::text) AS vendor_id,
            COALESCE(b.account_type::text ILIKE '%credit%', FALSE) AS card
       FROM transactions t
       LEFT JOIN transaction_splits s
         ON s.transaction_id::text = t.id::text AND s.company_id::text = t.company_id::text AND t.is_split
       LEFT JOIN bank_accounts b ON b.id::text = t.bank_account_id::text AND b.company_id::text = t.company_id::text
      WHERE t.company_id = $1
        AND ${counted} >= $2 AND ${counted} < $3
        AND t.transaction_type::text = 'DEBIT'
        AND t.is_void = FALSE AND t.transaction_status::text <> 'VOID'
        AND t.transfer_pair_transaction_id IS NULL AND t.exclude_from_gl = FALSE`,
    range,
  );
  const expenseRows = pool.query(
    `SELECT e.id, to_char(e.date, 'YYYY-MM-DD') AS date, e.description, e.amount::float8 AS amount, e.vendor_id
       FROM expenses e
       LEFT JOIN journal_entries j ON j.id::text = e.journal_entry_id::text AND j.company_id::text = e.company_id::text
      WHERE e.company_id = $1
        AND e.date >= $2 AND e.date < $3
        AND (j.id IS NULL OR j.status::text <> 'VOID')`,
    range,
  );
  const billRows = pool.query(
    `SELECT p.id, to_char(p.date, 'YYYY-MM-DD') AS date, b.description, p.amount::float8 AS amount, b.vendor_id
       FROM bill_payments p
       JOIN bills b ON b.id::text = p.bill_id::text AND b.company_id::text = p.company_id::text
       LEFT JOIN journal_entries j ON j.id::text = p.journal_entry_id::text AND j.company_id::text = p.company_id::text
      WHERE p.company_id = $1
        AND p.date >= $2 AND p.date < $3
        AND b.status::text <> 'VOID'
        AND (j.id IS NULL OR j.status::text <> 'VOID')`,
    range,
  );

  const [t, e, b] = await Promise.all([register, expenseRows, billRows]);
  return [
    ...t.rows.map((r): PaymentInput => {
      const notes = [
        r.check_number ? `check ${r.check_number}` : "",
        r.cleared !== r.date ? `cleared ${r.cleared.slice(5, 7)}/${r.cleared.slice(8, 10)}/${r.cleared.slice(0, 4)}` : "",
      ].filter(Boolean);
      return {
        source: "TRANSACTION",
        recordId: r.id,
        date: r.date,
        description: notes.length ? `${r.payee} (${notes.join(", ")})` : r.payee,
        amount: r.amount,
        vendorId: r.vendor_id,
        payee: r.payee,
        fromCardAccount: r.card,
        lineKind: r.import_line_kind,
      };
    }),
    ...e.rows.map((r): PaymentInput => ({
      source: "EXPENSE",
      recordId: r.id,
      date: r.date,
      description: r.description,
      amount: r.amount,
      vendorId: r.vendor_id,
      payee: null,
      fromCardAccount: false,
    })),
    ...b.rows.map((r): PaymentInput => ({
      source: "BILL_PAYMENT",
      recordId: r.id,
      date: r.date,
      description: r.description,
      amount: r.amount,
      vendorId: r.vendor_id,
      payee: null,
      fromCardAccount: false,
    })),
  ];
}

router.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

router.get("/", requireAuth, requireFinanceAccess, requireEnterprise, async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const currentYear = new Date().getUTCFullYear();
    // Through April, people opening this are almost always working on last year's forms.
    const defaultYear = Math.max(FIRST_YEAR, new Date().getUTCMonth() < 4 ? currentYear - 1 : currentYear);
    const year = req.query.year === undefined ? defaultYear : Number(req.query.year);
    if (!Number.isInteger(year) || year < FIRST_YEAR || year > currentYear) {
      throw new BadInput(`Choose a year from ${FIRST_YEAR} to ${currentYear}.`);
    }

    const [vendors, payments, rules, exclusions] = await Promise.all([
      loadVendors(companyId),
      loadPayments(companyId, year),
      pool.query(
        `SELECT payee_key AS key, payee, vendor_id AS "vendorId" FROM payee_1099_rules WHERE company_id = $1 ORDER BY payee`,
        [companyId],
      ),
      pool.query(
        `SELECT source, record_id AS "recordId", vendor_id AS "vendorId", reason FROM payment_1099_exclusions WHERE company_id = $1`,
        [companyId],
      ),
    ]);

    const payeeRules = rules.rows as PayeeRuleInput[];
    const report = buildReport(year, vendors.inputs, payments, payeeRules, exclusions.rows as ExclusionInput[]);
    const names = new Map(vendors.inputs.map((v) => [v.id, v.name]));

    const years: number[] = [];
    for (let y = currentYear; y >= FIRST_YEAR; y--) years.push(y);

    res.json({
      year,
      years,
      threshold: thresholdFor(year),
      vendors: report.vendors.map((v) => ({ ...v, taxIdMasked: vendors.masked.get(v.id) ?? null })),
      unmatchedPayees: report.unmatchedPayees,
      noVendor: report.noVendor,
      skipped: report.skipped,
      // A rule pointing at a vendor that has since been deleted no longer does anything.
      sortedPayees: payeeRules
        .filter((r) => r.vendorId === null || names.has(r.vendorId))
        .map((r) => ({ key: r.key, payee: r.payee, vendorId: r.vendorId, vendorName: r.vendorId ? names.get(r.vendorId)! : null })),
    });
  } catch (err) {
    fail(res, err, "report");
  }
});

/** How this vendor is treated: decide from the W-9, force a form type, or no 1099. */
router.put("/vendors/:vendorId", requireAuth, requireFinanceAccess, requireEnterprise, async (req, res) => {
  try {
    const user = userOf(req);
    const treatment = req.body?.treatment;
    if (typeof treatment !== "string" || !TREATMENTS.has(treatment)) throw new BadInput("That option is not valid.");
    const name = await vendorName(req.params.vendorId, user.companyId);
    await pool.query(
      `INSERT INTO vendor_1099_settings (company_id, vendor_id, treatment, updated_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (company_id, vendor_id)
       DO UPDATE SET treatment = EXCLUDED.treatment, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [user.companyId, req.params.vendorId, treatment, user.email],
    );
    const label: Record<string, string> = {
      AUTO: "decided from the W-9", NEC: "1099-NEC", MISC_RENT: "1099-MISC (rent)", NOT_REQUIRED: "no 1099",
    };
    audit(req, req.params.vendorId, `Set 1099 treatment for vendor "${name}" to: ${label[treatment]}`);
    res.json({ success: true });
  } catch (err) {
    fail(res, err, "treatment");
  }
});

/** Leave one payment out of a vendor's total, or (reason: null) count it again. */
router.put("/payments", requireAuth, requireFinanceAccess, requireEnterprise, async (req, res) => {
  try {
    const user = userOf(req);
    const { vendorId, source, recordId, reason } = req.body ?? {};
    if (typeof source !== "string" || !SOURCES.has(source) || typeof recordId !== "string" || !recordId) {
      throw new BadInput("That payment is not valid.");
    }
    if (reason !== null && (typeof reason !== "string" || !EXCLUSION_REASONS.has(reason))) {
      throw new BadInput("Choose a reason for leaving this payment out.");
    }
    const name = await vendorName(vendorId, user.companyId);

    if (reason === null) {
      await pool.query(
        `DELETE FROM payment_1099_exclusions WHERE company_id = $1 AND source = $2 AND record_id = $3 AND vendor_id = $4`,
        [user.companyId, source, recordId, vendorId],
      );
      audit(req, vendorId, `Counted a payment to "${name}" toward its 1099 again`);
    } else {
      const table = { TRANSACTION: "transactions", EXPENSE: "expenses", BILL_PAYMENT: "bill_payments" }[source];
      const { rowCount } = await pool.query(
        `SELECT 1 FROM ${table} WHERE id = $1 AND company_id = $2`,
        [recordId, user.companyId],
      );
      if (!rowCount) throw new BadInput("Payment not found.", 404);
      await pool.query(
        `INSERT INTO payment_1099_exclusions (company_id, source, record_id, vendor_id, reason, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (company_id, source, record_id, vendor_id)
         DO UPDATE SET reason = EXCLUDED.reason, updated_by = EXCLUDED.updated_by`,
        [user.companyId, source, recordId, vendorId, reason, user.email],
      );
      const label: Record<string, string> = {
        CARD: "paid by card or PayPal", REIMBURSEMENT: "a reimbursement", DUPLICATE: "a duplicate", OTHER: "other",
      };
      audit(req, vendorId, `Left a payment to "${name}" out of its 1099 total (${label[reason]})`);
    }
    res.json({ success: true });
  } catch (err) {
    fail(res, err, "payment");
  }
});

/** Sort a bank payee: it's this vendor, or (vendorId: null) it isn't a 1099 payee at all. */
router.put("/payees", requireAuth, requireFinanceAccess, requireEnterprise, async (req, res) => {
  try {
    const user = userOf(req);
    const { payee, vendorId } = req.body ?? {};
    if (typeof payee !== "string" || payee.length > 500 || !nameKey(payee)) throw new BadInput("That payee is not valid.");
    const name = vendorId === null ? null : await vendorName(vendorId, user.companyId);
    await pool.query(
      `INSERT INTO payee_1099_rules (company_id, payee_key, payee, vendor_id, updated_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (company_id, payee_key)
       DO UPDATE SET payee = EXCLUDED.payee, vendor_id = EXCLUDED.vendor_id, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [user.companyId, nameKey(payee), payee.trim(), vendorId, user.email],
    );
    audit(req, vendorId, name ? `Matched bank payee "${payee.trim()}" to vendor "${name}" for 1099s` : `Marked bank payee "${payee.trim()}" as not a 1099 payee`);
    res.json({ success: true });
  } catch (err) {
    fail(res, err, "payee");
  }
});

/** Undo the above. */
router.delete("/payees", requireAuth, requireFinanceAccess, requireEnterprise, async (req, res) => {
  try {
    const user = userOf(req);
    const key = req.body?.key;
    if (typeof key !== "string" || !key) throw new BadInput("That payee is not valid.");
    const { rows } = await pool.query(
      `DELETE FROM payee_1099_rules WHERE company_id = $1 AND payee_key = $2 RETURNING payee, vendor_id`,
      [user.companyId, key],
    );
    if (!rows[0]) throw new BadInput("Payee not found.", 404);
    audit(req, rows[0].vendor_id, `Undid the 1099 sorting of bank payee "${rows[0].payee}"`);
    res.json({ success: true });
  } catch (err) {
    fail(res, err, "payee undo");
  }
});

export default router;
