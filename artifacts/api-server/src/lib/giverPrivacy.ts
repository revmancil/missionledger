/**
 * In Enterprise organizations, who gave is visible only to people with finance access.
 *
 * Names reach people through the register, reports and dashboard as well as the giving pages, so
 * they are removed from responses in one place: any row that belongs to money coming in loses its
 * payee, description and memo, and donor fields are cleared wherever they appear. Amounts, dates
 * and accounts are untouched, so totals still agree.
 */
import type { Request, Response, NextFunction } from "express";
import { pool } from "@workspace/db";
import { getEntitlements } from "./entitlements";
import { pathIsOrUnder, requestPath } from "./requestPath";

export const HIDDEN_GIVER = "Deposit (name hidden)";

/** The routes whose responses include register or ledger rows. */
const ROW_PATHS = [
  "/api/transactions", "/api/reports", "/api/dashboard", "/api/reconciliation", "/api/period-close",
  "/api/funds", "/api/chart-of-accounts", "/api/custom-reports", "/api/bank-accounts",
  "/api/bank-transactions", "/api/accounts", "/api/journal-entries", "/api/plaid",
  "/api/board-report", "/api/financial-summary",
];

/** True when this person may not see who gave. Fails closed if the plan can't be checked. */
export async function hidesGivers(user: { companyId: string; financeAccess?: boolean }): Promise<boolean> {
  if (user.financeAccess === true) return false;
  try {
    return (await getEntitlements(user.companyId)).enterprise;
  } catch (err) {
    console.error("[privacy] could not check the plan:", (err as Error).message);
    return true;
  }
}

/** Ids of every register row, ledger line and bank-feed line that records money coming in. */
async function moneyInIds(companyId: string): Promise<Set<string>> {
  const { rows } = await pool.query(
    `SELECT t.id::text AS id FROM transactions t
       WHERE t.company_id::text = $1 AND t.transaction_type::text = 'CREDIT'
     UNION ALL
     SELECT g.id::text FROM gl_entries g JOIN transactions t ON t.id::text = g.transaction_id::text
       WHERE g.company_id::text = $1 AND t.company_id::text = $1 AND t.transaction_type::text = 'CREDIT'
     UNION ALL
     SELECT b.id::text FROM bank_transactions b
       WHERE b.company_id::text = $1 AND b.type::text = 'CREDIT'`,
    [companyId],
  );
  return new Set(rows.map((r) => r.id as string));
}

function mask(value: unknown, ids: Set<string>, inside: boolean): unknown {
  if (Array.isArray(value)) return value.map((v) => mask(v, ids, inside));
  if (!value || typeof value !== "object" || typeof (value as { toJSON?: unknown }).toJSON === "function") return value;
  const source = value as Record<string, unknown>;
  const row = [source.id, source.transactionId, source.groupKey].some((v) => typeof v === "string" && ids.has(v));
  const hidden = inside || row;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(source)) out[key] = mask(child, ids, hidden);
  if (out.donorName) out.donorName = null;
  if (out.donorEmail) out.donorEmail = null;
  if (row) {
    for (const key of ["payee", "description"]) if (typeof out[key] === "string" && out[key]) out[key] = HIDDEN_GIVER;
    if (out.merchantName) out.merchantName = null;
    // The duplicate check is built from the payee.
    if (out.transactionFingerprint) out.transactionFingerprint = null;
  }
  // Memos on a gift, including its split lines, often carry the giver's name.
  if (hidden) for (const key of ["memo", "notes"]) if (out[key]) out[key] = null;
  return out;
}

/** The response body with givers removed, when the person asking may not see them. */
export function protectPayload<T>(res: Response, payload: T): T {
  const ids = res.locals.hiddenGiftIds as Set<string> | undefined;
  return ids ? (mask(payload, ids, false) as T) : payload;
}

/** Called by requireAuth for people without finance access. */
export async function guardGiverNames(req: Request<any>, res: Response): Promise<void> {
  const user = (req as any).user;
  const path = requestPath(req.originalUrl);
  if (!ROW_PATHS.some((p) => pathIsOrUnder(path, p))) return;
  if (res.locals.hiddenGiftIds || !(await hidesGivers(user))) return;
  res.locals.hiddenGiftIds = await moneyInIds(user.companyId);
  const json = res.json.bind(res);
  res.json = (body: unknown) => json(protectPayload(res, body));
}

/** True when the record is money coming in: a giving record, or a deposit in the register. */
export async function isMoneyIn(companyId: string, entityType: string, entityId: string): Promise<boolean> {
  if (entityType === "DONATION") return true;
  if (entityType !== "TRANSACTION") return false;
  const { rows } = await pool.query(
    `SELECT 1 FROM transactions WHERE company_id::text = $1 AND id::text = $2 AND transaction_type::text = 'CREDIT'`,
    [companyId, entityId],
  );
  return rows.length > 0;
}

/** Audit entries that carry only counts, account names and dates. */
const NAMELESS_ENTRY = /^(Imported \d|History import:|Undid a history import|Matched \d)/;

type AuditEntry = {
  entityType: string | null; entityId: string | null; description: string; oldValue?: unknown; newValue?: unknown;
};

/**
 * The audit log spells names out in its text, so entries about a deposit or a member are reworded
 * for people who may not see them. The entry itself, who did it and when, always stays.
 */
export async function protectAuditLog<T extends AuditEntry>(
  user: { companyId: string; financeAccess?: boolean; memberAccess?: boolean },
  entries: T[],
): Promise<T[]> {
  if (!(await hidesGivers(user))) {
    if (user.memberAccess === true) return entries;
    return entries.map((e) => (e.entityType === "MEMBER" ? hideEntry(e, "Change to member records") : e));
  }
  const { rows } = await pool.query(
    `SELECT id::text AS id FROM transactions WHERE company_id::text = $1 AND transaction_type::text = 'DEBIT'`,
    [user.companyId],
  );
  const paidOut = new Set(rows.map((r) => r.id as string));
  return entries.map((e) => {
    if (e.entityType === "MEMBER" && user.memberAccess !== true) return hideEntry(e, "Change to member records");
    // Anything not known to be money going out is treated as a gift.
    if (e.entityType === "TRANSACTION" && !paidOut.has(String(e.entityId)) && !NAMELESS_ENTRY.test(e.description)) {
      return hideEntry(e, "Change to a deposit (name hidden)");
    }
    if (e.entityType === "ATTACHMENT") return hideEntry(e, "Change to an attached file");
    return e;
  });
}

function hideEntry<T extends AuditEntry>(entry: T, description: string): T {
  return { ...entry, description, oldValue: null, newValue: null };
}

/** Route guard for giving records. Place after requireAuth. Other plans are unaffected. */
export async function requireGivingAccess<P = Record<string, string>>(
  req: Request<P>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  if (await hidesGivers((req as any).user)) {
    res.status(403).json({ error: "FINANCE_ACCESS_REQUIRED", message: "Seeing who gave requires finance access. Ask a Primary Admin to grant it." });
    return;
  }
  next();
}
