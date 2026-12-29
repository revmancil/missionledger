/**
 * What the rest of the app needs to know about checks written in MissionLedger: recognizing the
 * same check when the bank reports it, and undoing a check's effects when it is voided.
 *
 * ID column types differ between databases (uuid in some, text in others), so raw SQL casts IDs
 * to text wherever it compares them with anything but a single parameter.
 */

import { db, pool, bills, billPayments } from "@workspace/db";
import { and, eq } from "drizzle-orm";

/**
 * The number from a bank line that describes a paper check, such as "CHECK 1043". Only a
 * description that starts with "check" counts, so "CHECKCARD 0405" or a transfer to an account
 * ending in digits is never mistaken for one.
 */
export function checkNumberFromText(text: string): string | null {
  const m = /^\s*(?:paid\s+|substitute\s+|paper\s+)?check\s*(?:#|no\.?|number)?\s*0*([1-9]\d{0,9})\b/i.exec(text);
  return m ? m[1]! : null;
}

/** "001043" and "1043" are the same check. Null for anything that isn't a plain number. */
export function normalizeCheckNumber(value: unknown): string | null {
  const s = String(value ?? "").trim().replace(/^#/, "");
  if (!/^\d{1,12}$/.test(s)) return null;
  const n = s.replace(/^0+/, "");
  return n || null;
}

export interface BankCheckLine {
  checkNumber: string | null;
  amount: number;
  date: Date;
  type: "DEBIT" | "CREDIT";
}

export interface RegisterCheckMatches {
  /** Index of the bank line → the register transaction it is. */
  matches: Map<number, string>;
  /** Check numbers found in the register for a different amount, worth a person's attention. */
  warnings: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const cents = (n: number) => Math.round(Number(n) * 100);

/**
 * Finds which bank lines are checks already in the register, so they aren't entered twice.
 * A match needs the same bank account, check number and amount. Payroll paid without a printed
 * check, and payroll tax deposits, have no number, so those go by amount and a date close by.
 */
export async function matchRegisterChecks(
  companyId: string,
  bankAccountId: string,
  lines: BankCheckLine[],
): Promise<RegisterCheckMatches> {
  const matches = new Map<number, string>();
  const warnings: string[] = [];
  const wanted = lines
    .map((line, index) => ({ line, index, number: normalizeCheckNumber(line.checkNumber) }))
    .filter((w) => w.number !== null && w.line.type === "DEBIT");
  const used = new Set<string>();
  const wrongAmount = new Set<number>();
  if (wanted.length > 0) {
  const { rows } = await pool.query(
    `SELECT id::text AS id, ltrim(trim(check_number), '#0') AS number, amount::float8 AS amount, date
       FROM transactions
      WHERE company_id = $1 AND bank_account_id = $2 AND is_void = FALSE
        AND transaction_type::text = 'DEBIT'
        AND ltrim(trim(check_number), '#0') = ANY($3::text[])
      ORDER BY date`,
    [companyId, bankAccountId, [...new Set(wanted.map((w) => w.number))]],
  );

  for (const { line, index, number } of wanted) {
    // Written up to a year before it cleared; a few days' grace for dates entered late.
    const sameNumber = rows.filter((r) => {
      const age = line.date.getTime() - new Date(r.date).getTime();
      return r.number === number && age <= 400 * DAY_MS && age >= -5 * DAY_MS && !used.has(r.id);
    });
    const exact = sameNumber.find((r) => cents(r.amount) === cents(line.amount));
    if (exact) {
      used.add(exact.id);
      matches.set(index, exact.id);
    } else if (sameNumber.length > 0) {
      wrongAmount.add(index);
      warnings.push(
        `Check ${number} cleared for $${line.amount.toFixed(2)}, but the register shows $${Number(sameNumber[0].amount).toFixed(2)}. Compare them with the bank statement.`,
      );
    }
  }
  }

  const rest = lines
    .map((line, index) => ({ line, index }))
    .filter(({ line, index }) => line.type === "DEBIT" && !matches.has(index) && !wrongAmount.has(index));
  if (rest.length === 0) return { matches, warnings };
  // Rows the bank feed has already claimed for one of its lines can't be claimed again.
  const { rows: payroll } = await pool.query(
    `SELECT t.id::text AS id, t.amount::float8 AS amount, t.date FROM transactions t
      WHERE t.company_id = $1 AND t.bank_account_id = $2 AND t.is_void = FALSE AND t.transaction_type::text = 'DEBIT'
        AND t.import_line_kind IN ('PAYROLL', 'PAYROLL_TAX') AND COALESCE(t.check_number, '') = ''
        AND NOT EXISTS (SELECT 1 FROM check_bank_matches m
                         WHERE m.company_id = t.company_id::text AND m.transaction_id = t.id::text)`,
    [companyId, bankAccountId],
  );
  for (const { line, index } of rest) {
    const apart = (r: { date: string | Date }) => line.date.getTime() - new Date(r.date).getTime();
    const [nearest] = payroll
      .filter((r) => !used.has(r.id) && cents(r.amount) === cents(line.amount) && apart(r) >= -3 * DAY_MS && apart(r) <= 10 * DAY_MS)
      .sort((a, b) => Math.abs(apart(a)) - Math.abs(apart(b)));
    if (nearest) {
      used.add(nearest.id);
      matches.set(index, nearest.id);
    }
  }
  return { matches, warnings };
}

/** The bank has paid these. Reconciled rows are left alone. */
export async function markChecksCleared(companyId: string, transactionIds: string[]): Promise<void> {
  if (transactionIds.length === 0) return;
  await pool.query(
    `UPDATE transactions SET transaction_status = 'CLEARED', updated_at = NOW()
      WHERE company_id = $1 AND id::text = ANY($2::text[]) AND transaction_status::text = 'UNCLEARED'`,
    [companyId, transactionIds],
  );
}

export interface WrittenCheck {
  id: string;
  checkNumber: string;
}

/** The check written in MissionLedger that this register row records, if it is one. */
export async function writtenCheckFor(companyId: string, transactionId: string): Promise<WrittenCheck | null> {
  const { rows } = await pool.query(
    `SELECT id, check_number AS "checkNumber" FROM printed_checks
      WHERE company_id = $1 AND transaction_id = $2 AND status <> 'VOID' LIMIT 1`,
    [companyId, transactionId],
  );
  return rows[0] ?? null;
}

/** Sets a bill's status from what has actually been paid on it. */
export async function refreshBillStatus(companyId: string, billId: string): Promise<void> {
  const [bill] = await db.select().from(bills).where(and(eq(bills.id, billId), eq(bills.companyId, companyId))).limit(1);
  if (!bill || bill.status === "VOID") return;
  const payments = await db
    .select({ amount: billPayments.amount })
    .from(billPayments)
    .where(and(eq(billPayments.billId, billId), eq(billPayments.companyId, companyId)));
  const paid = payments.reduce((s, p) => s + cents(p.amount || 0), 0);
  const status = paid <= 0 ? "PENDING" : paid >= cents(bill.amount) ? "PAID" : "PARTIAL";
  await db.update(bills).set({ status, updatedAt: new Date() }).where(and(eq(bills.id, billId), eq(bills.companyId, companyId)));
}

/**
 * After a check's register row is voided: mark the check void (its number stays used) and take
 * its payments off any bills, which reopens them.
 */
export async function releaseCheck(companyId: string, transactionId: string, userId: string): Promise<void> {
  await pool.query(
    `UPDATE printed_checks SET status = 'VOID', voided_by = $3, voided_at = NOW()
      WHERE company_id = $1 AND transaction_id = $2 AND status <> 'VOID'`,
    [companyId, transactionId, userId],
  );
  const removed = await db
    .delete(billPayments)
    .where(and(eq(billPayments.companyId, companyId), eq(billPayments.transactionId, transactionId)))
    .returning({ billId: billPayments.billId });
  for (const billId of new Set(removed.map((r) => r.billId))) {
    await refreshBillStatus(companyId, billId);
  }
}
