/**
 * Writing checks on pre-printed stock. A check is an ordinary uncleared register row (so it posts
 * to the books, reconciles and counts for 1099s like any other payment) plus a record of what was
 * printed. No bank or routing numbers are stored or printed: the stock already has them.
 */

import { Router, type Request, type Response } from "express";
import {
  db, pool, transactions, transactionSplits, bankAccounts, chartOfAccounts, vendors, bills, billPayments,
} from "@workspace/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { requireAuth, requireAdmin, type AuthUser } from "../lib/auth";
import { requireEnterprise, requireFinanceAccess } from "../lib/entitlements";
import { foreignIdError } from "../lib/ownership";
import { generateGlEntries, voidGlEntries } from "../lib/gl";
import { recomputeBankBalanceFromTransactions as recomputeBankBalance } from "../lib/bankBalance";
import { getClosedUntil, isInClosedPeriod, closedUntilLabel } from "../lib/periodLock";
import { releaseCheck, refreshBillStatus } from "../lib/checks";
import { movePaycheck, filedPaycheckMessage } from "../lib/paychecks";
import { logAudit } from "../lib/audit";

const router = Router();
const read = [requireAuth, requireFinanceAccess, requireEnterprise] as const;
const write = [requireAuth, requireAdmin, requireFinanceAccess, requireEnterprise] as const;

const POSITIONS = ["TOP", "MIDDLE", "BOTTOM"] as const;
/** Kinds of account a check may be filed to. Income would not balance against money going out. */
const PAYABLE_TYPES = new Set(["EXPENSE", "ASSET", "LIABILITY"]);
const MAX_AMOUNT = 99_999_999.99;
/** The filled-in parts of a check that can be moved one at a time to suit different stock. */
const FIELDS = ["date", "payee", "amount", "words", "address", "memo"] as const;
/** Inches a single field may be moved either way. */
const FIELD_RANGE = 3;

export class CheckError extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string) {
    super(message);
  }
}

function userOf(req: Request<any>): AuthUser {
  return (req as any).user as AuthUser;
}

function fail(res: Response, err: unknown, what: string): void {
  if (err instanceof CheckError) return void res.status(err.status).json({ error: err.message, code: err.code });
  console.error(`[checks] ${what} failed:`, err);
  res.status(500).json({ error: "Internal server error" });
}

const cents = (n: number) => Math.round(n * 100);
const money = (n: number) => `$${n.toFixed(2)}`;

function readDate(value: unknown): string {
  const s = String(value ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T12:00:00.000Z`))) {
    throw new CheckError("Enter the date on the check.");
  }
  return s;
}

function readAmount(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_AMOUNT || Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) {
    throw new CheckError("Enter an amount above zero, in dollars and cents.");
  }
  return Math.round(n * 100) / 100;
}

function readInches(value: unknown, range: number, message: string): number {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || Math.abs(n) > range) throw new CheckError(message);
  return Math.round(n * 1000) / 1000;
}

/** Keeps only known fields that were actually moved. */
function readFields(value: unknown): Record<string, { x: number; y: number }> {
  const given = (value ?? {}) as Record<string, { x?: unknown; y?: unknown }>;
  const out: Record<string, { x: number; y: number }> = {};
  const tooFar = `A field can be moved up to ${FIELD_RANGE} inches either way.`;
  for (const key of FIELDS) {
    const x = readInches(given[key]?.x, FIELD_RANGE, tooFar);
    const y = readInches(given[key]?.y, FIELD_RANGE, tooFar);
    if (x || y) out[key] = { x, y };
  }
  return out;
}

const text = (value: unknown, max: number) => String(value ?? "").trim().slice(0, max);

async function bankFor(companyId: string, bankAccountId: unknown) {
  const [bank] = await db
    .select()
    .from(bankAccounts)
    .where(and(eq(bankAccounts.id, String(bankAccountId ?? "")), eq(bankAccounts.companyId, companyId)));
  if (!bank) throw new CheckError("Choose the bank account the check is drawn on.");
  if (/credit/i.test(bank.accountType)) throw new CheckError("Checks can't be written on a credit card account.");
  if (bank.glAccountId) {
    const [linked] = await db
      .select({ id: chartOfAccounts.id })
      .from(chartOfAccounts)
      .where(and(eq(chartOfAccounts.id, bank.glAccountId), eq(chartOfAccounts.companyId, companyId)));
    if (!linked) throw new CheckError("This bank account's ledger account is missing. Fix it under Bank Accounts first.");
  }
  return bank;
}

export interface CheckLine {
  chartAccountId: string;
  fundId: string | null;
  vendorId: string | null;
  amount: number;
  memo: string | null;
}

export interface Draft {
  payee: string;
  /** What the register and books show, when it shouldn't be the name on the check (paychecks). */
  registerPayee?: string;
  /** Marks register rows that reports treat differently, such as "PAYROLL". */
  lineKind?: string | null;
  vendorId: string | null;
  address: string | null;
  memo: string | null;
  amount: number;
  lines: CheckLine[];
  stub: { description: string; amount: number }[];
  billItems: { billId: string; amount: number }[];
}

/** Every line must be filed to one of the organization's own accounts that money can go out to. */
async function checkAccounts(companyId: string, bank: { glAccountId: string | null }, lines: CheckLine[]): Promise<void> {
  const ids = [...new Set(lines.map((l) => l.chartAccountId))];
  const rows = await db
    .select({ id: chartOfAccounts.id, type: chartOfAccounts.type })
    .from(chartOfAccounts)
    .where(and(eq(chartOfAccounts.companyId, companyId), inArray(chartOfAccounts.id, ids)));
  if (rows.length !== ids.length) throw new CheckError("Choose an account from your chart of accounts for each line.");
  if (rows.some((r) => !PAYABLE_TYPES.has(r.type))) {
    throw new CheckError("A check can be filed to an expense, asset or liability account, not to income or equity.");
  }
  if (bank.glAccountId && ids.includes(bank.glAccountId)) {
    throw new CheckError("A check can't be filed to the bank account it is drawn on.");
  }
}

export type Trx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Takes the next numbers from the stock. Locks the settings row so two people can't share one. */
export async function takeNumbers(trx: Trx, companyId: string, bankAccountId: string, count: number): Promise<string[]> {
  const found: any = await trx.execute(sql`
    SELECT next_number FROM check_settings
     WHERE company_id = ${companyId} AND bank_account_id = ${bankAccountId} FOR UPDATE`);
  const next = Number(found.rows?.[0]?.next_number);
  if (!next) throw new CheckError("Set the next check number for this account first.", 409, "NO_CHECK_NUMBER");
  const numbers = Array.from({ length: count }, (_, i) => String(next + i));
  for (const number of numbers) {
    const used: any = await trx.execute(sql`
      SELECT 1 FROM transactions
       WHERE company_id = ${companyId} AND bank_account_id = ${bankAccountId}
         AND transaction_type::text = 'DEBIT' AND ltrim(trim(check_number), '#0') = ${number}
      UNION ALL
      SELECT 1 FROM printed_checks
       WHERE company_id = ${companyId} AND bank_account_id = ${bankAccountId} AND check_number = ${number}
      LIMIT 1`);
    if (used.rows?.length) {
      throw new CheckError(`Check ${number} is already in the register. Change the next check number for this account.`, 409, "NUMBER_USED");
    }
  }
  await trx.execute(sql`
    UPDATE check_settings SET next_number = ${next + count}, updated_at = NOW()
     WHERE company_id = ${companyId} AND bank_account_id = ${bankAccountId}`);
  return numbers;
}

/** The register row and its split lines, with or without a check number. */
export async function insertRegisterPayment(
  trx: Trx,
  companyId: string,
  bankAccountId: string,
  date: string,
  number: string | null,
  draft: Draft,
): Promise<string> {
  const registerPayee = draft.registerPayee ?? draft.payee;
  const isSplit = draft.lines.length > 1;
  const funds = new Set(draft.lines.map((l) => l.fundId));
  const when = new Date(`${date}T12:00:00.000Z`);
  const [row] = await trx
    .insert(transactions)
    .values({
      companyId,
      bankAccountId,
      date: when,
      payee: registerPayee,
      vendorId: draft.vendorId,
      importLineKind: draft.lineKind ?? null,
      amount: draft.amount,
      type: "DEBIT",
      status: "UNCLEARED",
      chartAccountId: isSplit ? null : draft.lines[0]!.chartAccountId,
      isSplit,
      memo: draft.memo,
      checkNumber: number,
      checkWrittenDate: number ? date : null,
      fundId: funds.size === 1 ? draft.lines[0]!.fundId : null,
      isVoid: false,
      transactionFingerprint: `${draft.amount.toFixed(2)}_${date}_${registerPayee.toLowerCase().replace(/\s+/g, " ")}`,
    })
    .returning();
  if (isSplit) {
    for (const [sortOrder, l] of draft.lines.entries()) {
      await trx.insert(transactionSplits).values({
        transactionId: row.id,
        companyId,
        chartAccountId: l.chartAccountId,
        vendorId: l.vendorId,
        fundId: l.fundId,
        amount: l.amount,
        memo: l.memo,
        functionalType: null,
        sortOrder,
      });
    }
  }
  return row.id;
}

/** The register entry and the record of what gets printed. */
export async function insertCheck(
  trx: Trx,
  user: AuthUser,
  bankAccountId: string,
  date: string,
  number: string,
  draft: Draft,
  replacesId: string | null = null,
): Promise<{ checkId: string; transactionId: string }> {
  const companyId = user.companyId;
  const transactionId = await insertRegisterPayment(trx, companyId, bankAccountId, date, number, draft);
  const checkId = crypto.randomUUID();
  await trx.execute(sql`
    INSERT INTO printed_checks
      (id, company_id, bank_account_id, transaction_id, check_number, check_date, payee, address,
       amount, memo, stub, replaces_id, created_by)
    VALUES
      (${checkId}, ${companyId}, ${bankAccountId}, ${String(transactionId)}, ${number}, ${date}, ${draft.payee},
       ${draft.address}, ${draft.amount}, ${draft.memo}, ${JSON.stringify(draft.stub)}::jsonb, ${replacesId}, ${user.id})`);
  return { checkId, transactionId };
}

/** Posts the new rows to the books and updates the balance, once they are safely saved. */
async function postChecks(req: Request<any>, bankAccountId: string, ids: string[], action: string): Promise<string[]> {
  const user = userOf(req);
  const warnings: string[] = [];
  for (const id of ids) {
    const result = await generateGlEntries(id, user.companyId).catch((e) => {
      console.error("[GL] check posting error:", e);
      return undefined;
    });
    if (!result?.posted) warnings.push("A check was saved but didn't post to the books. Open it in the register and save it again.");
  }
  await recomputeBankBalance(bankAccountId, user.companyId).catch((e) => console.error("[Balance] check sync error:", e));
  for (const id of ids) {
    const [tx] = await db.select().from(transactions).where(and(eq(transactions.id, id), eq(transactions.companyId, user.companyId)));
    if (!tx) continue;
    logAudit({
      req,
      companyId: user.companyId,
      userId: user.id,
      userEmail: user.email,
      userName: user.name,
      action: "CREATE",
      entityType: "TRANSACTION",
      entityId: id,
      description: `${action} check ${tx.checkNumber} to ${tx.payee} for ${money(tx.amount)}`,
    });
  }
  return warnings;
}

const CHECK_COLUMNS = `
  c.id, c.check_number AS "checkNumber", to_char(c.check_date, 'YYYY-MM-DD') AS date, c.payee, c.address,
  c.amount::float8 AS amount, c.memo, c.stub, c.status, c.bank_account_id AS "bankAccountId",
  c.transaction_id AS "transactionId", b.name AS "bankName", t.transaction_status::text AS "bankStatus"`;

/** Newest first. With ids, just those, in number order, ready to print. */
async function listChecks(companyId: string, ids?: string[]) {
  const { rows } = await pool.query(
    `SELECT ${CHECK_COLUMNS}
       FROM printed_checks c
       LEFT JOIN bank_accounts b ON b.id::text = c.bank_account_id AND b.company_id::text = c.company_id
       LEFT JOIN transactions t ON t.id::text = c.transaction_id AND t.company_id::text = c.company_id
      WHERE c.company_id = $1 ${ids ? "AND c.id = ANY($2::text[])" : ""}
      ORDER BY ${ids ? "c.check_number::bigint" : "c.created_at DESC, c.check_number::bigint DESC LIMIT 300"}`,
    ids ? [companyId, ids] : [companyId],
  );
  return rows;
}

router.get("/", ...read, async (req, res) => {
  try {
    res.json(await listChecks(userOf(req).companyId));
  } catch (err) {
    fail(res, err, "list");
  }
});

/** Each account checks can be drawn on, with its stock settings. */
router.get("/setup", ...read, async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const banks = await db.select().from(bankAccounts).where(eq(bankAccounts.companyId, companyId));
    const { rows: saved } = await pool.query(
      `SELECT bank_account_id, next_number, position, offset_x::float8 AS offset_x, offset_y::float8 AS offset_y,
              fields, show_address
         FROM check_settings WHERE company_id = $1`,
      [companyId],
    );
    const { rows: highest } = await pool.query(
      `SELECT bank_account_id::text AS bank_account_id, MAX(trim(check_number)::bigint)::text AS highest
         FROM transactions
        WHERE company_id = $1 AND transaction_type::text = 'DEBIT' AND trim(check_number) ~ '^[0-9]{1,9}$'
        GROUP BY bank_account_id`,
      [companyId],
    );
    res.json(
      banks
        .filter((b) => b.isActive && !/credit/i.test(b.accountType))
        .map((b) => {
          const s = saved.find((r) => r.bank_account_id === b.id);
          const top = highest.find((r) => r.bank_account_id === b.id)?.highest;
          return {
            id: b.id,
            name: b.name,
            lastFour: b.lastFour,
            nextNumber: s?.next_number ?? null,
            suggestedNumber: top ? Number(top) + 1 : null,
            position: s?.position ?? "TOP",
            offsetX: s?.offset_x ?? 0,
            offsetY: s?.offset_y ?? 0,
            fields: s?.fields ?? {},
            showAddress: s?.show_address ?? true,
          };
        }),
    );
  } catch (err) {
    fail(res, err, "setup");
  }
});

router.put("/setup/:bankAccountId", ...write, async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const bank = await bankFor(companyId, req.params.bankAccountId);
    const nextNumber = Number(req.body?.nextNumber);
    if (!Number.isInteger(nextNumber) || nextNumber < 1 || nextNumber > 999_999_999) {
      throw new CheckError("Enter the number on the next blank check.");
    }
    const position = String(req.body?.position ?? "TOP");
    if (!(POSITIONS as readonly string[]).includes(position)) throw new CheckError("Choose where the check sits on the page.");
    const tooFar = "The whole page can be nudged up to 1 inch either way.";
    const offsetX = readInches(req.body?.offsetX, 1, tooFar);
    const offsetY = readInches(req.body?.offsetY, 1, tooFar);
    const fields = readFields(req.body?.fields);
    const showAddress = req.body?.showAddress !== false;
    await pool.query(
      `INSERT INTO check_settings
         (company_id, bank_account_id, next_number, position, offset_x, offset_y, fields, show_address)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
       ON CONFLICT (company_id, bank_account_id) DO UPDATE
         SET next_number = $3, position = $4, offset_x = $5, offset_y = $6, fields = $7::jsonb,
             show_address = $8, updated_at = NOW()`,
      [companyId, bank.id, nextNumber, position, offsetX, offsetY, JSON.stringify(fields), showAddress],
    );
    res.json({ success: true });
  } catch (err) {
    fail(res, err, "save setup");
  }
});

/** Writes one check that isn't paying an entered bill. */
router.post("/", ...write, async (req, res) => {
  try {
    const user = userOf(req);
    const { companyId } = user;
    const bank = await bankFor(companyId, req.body?.bankAccountId);
    const date = readDate(req.body?.date);
    const rawLines: any[] = Array.isArray(req.body?.lines) ? req.body.lines : [];
    if (rawLines.length === 0 || rawLines.length > 20) throw new CheckError("A check needs between 1 and 20 lines.");

    const vendorId = req.body?.vendorId ? String(req.body.vendorId) : null;
    const bad = await foreignIdError(companyId, {
      vendor: vendorId,
      glAccount: rawLines.map((l) => l?.chartAccountId),
      fund: rawLines.map((l) => l?.fundId),
    });
    if (bad) throw new CheckError(bad);
    const [vendor] = vendorId
      ? await db.select().from(vendors).where(and(eq(vendors.id, vendorId), eq(vendors.companyId, companyId)))
      : [];
    const payee = text(req.body?.payee, 80) || vendor?.name || "";
    if (!payee) throw new CheckError("Enter who the check is made out to.");
    const memo = text(req.body?.memo, 60) || null;

    const lines: CheckLine[] = rawLines.map((l) => ({
      chartAccountId: String(l?.chartAccountId ?? ""),
      fundId: l?.fundId ? String(l.fundId) : null,
      vendorId,
      amount: readAmount(l?.amount),
      memo: text(l?.description, 200) || null,
    }));
    await checkAccounts(companyId, bank, lines);
    const amount = lines.reduce((s, l) => s + cents(l.amount), 0) / 100;
    if (amount > MAX_AMOUNT) throw new CheckError("That amount is too large for one check.");

    const closedUntil = await getClosedUntil(companyId);
    if (isInClosedPeriod(`${date}T12:00:00.000Z`, closedUntil)) {
      throw new CheckError(`This period is locked through ${closedUntilLabel(closedUntil)}.`, 403, "PERIOD_LOCKED");
    }

    if (req.body?.confirmDuplicate !== true) {
      const { rows } = await pool.query(
        `SELECT check_number, to_char(date, 'MM/DD/YYYY') AS on_date FROM transactions
          WHERE company_id = $1 AND bank_account_id = $2 AND is_void = FALSE AND transaction_type::text = 'DEBIT'
            AND lower(trim(payee)) = lower($3) AND amount::numeric = $4::numeric
            AND date BETWEEN $5::date - INTERVAL '30 days' AND $5::date + INTERVAL '31 days'
          LIMIT 1`,
        [companyId, bank.id, payee, amount, date],
      );
      if (rows.length) {
        const how = rows[0].check_number ? `by check ${rows[0].check_number}` : "";
        throw new CheckError(
          `${payee} was already paid ${money(amount)} ${how} on ${rows[0].on_date}. Write this check anyway?`,
          409,
          "POSSIBLE_DUPLICATE",
        );
      }
    }

    const draft: Draft = {
      payee,
      vendorId,
      address: vendor?.address ?? null,
      memo,
      amount,
      lines,
      stub: lines.map((l) => ({ description: l.memo || memo || "Payment", amount: l.amount })),
      billItems: [],
    };
    const created = await db.transaction(async (trx) => {
      const [number] = await takeNumbers(trx, companyId, bank.id, 1);
      return insertCheck(trx, user, bank.id, date, number!, draft);
    });
    const warnings = await postChecks(req, bank.id, [created.transactionId], "Wrote");
    res.status(201).json({ checks: await listChecks(companyId, [created.checkId]), warnings });
  } catch (err) {
    fail(res, err, "write");
  }
});

/** Pays entered bills: one check per vendor, however many of their bills are chosen. */
router.post("/pay-bills", ...write, async (req, res) => {
  try {
    const user = userOf(req);
    const { companyId } = user;
    const bank = await bankFor(companyId, req.body?.bankAccountId);
    const date = readDate(req.body?.date);
    const items: { billId: string; amount: number }[] = (Array.isArray(req.body?.items) ? req.body.items : []).map(
      (i: any) => ({ billId: String(i?.billId ?? ""), amount: readAmount(i?.amount) }),
    );
    if (items.length === 0 || items.length > 100) throw new CheckError("Choose between 1 and 100 bills.");
    if (new Set(items.map((i) => i.billId)).size !== items.length) throw new CheckError("A bill is listed twice.");

    const closedUntil = await getClosedUntil(companyId);
    if (isInClosedPeriod(`${date}T12:00:00.000Z`, closedUntil)) {
      throw new CheckError(`This period is locked through ${closedUntilLabel(closedUntil)}.`, 403, "PERIOD_LOCKED");
    }

    const vendorRows = await db.select().from(vendors).where(eq(vendors.companyId, companyId));
    const vendorById = new Map(vendorRows.map((v) => [v.id, v]));

    const created = await db.transaction(async (trx) => {
      const ids = items.map((i) => i.billId);
      // Locked so the same bill can't be paid by two people at once.
      const found = await trx
        .select()
        .from(bills)
        .where(and(eq(bills.companyId, companyId), inArray(bills.id, ids)))
        .for("update");
      const paidRows = await trx
        .select()
        .from(billPayments)
        .where(and(eq(billPayments.companyId, companyId), inArray(billPayments.billId, ids)));

      const byVendor = new Map<string, { bill: (typeof found)[number]; amount: number }[]>();
      for (const item of items) {
        const bill = found.find((b) => b.id === item.billId);
        if (!bill) throw new CheckError("One of those bills no longer exists.", 404);
        const name = `"${bill.description}"`;
        if (bill.status === "VOID") throw new CheckError(`${name} is void.`);
        if (!bill.vendorId || !vendorById.has(bill.vendorId)) throw new CheckError(`${name} has no vendor. Add one to the bill first.`);
        if (!bill.accountId) throw new CheckError(`${name} has no expense account. Add one to the bill first.`);
        const paid = paidRows.filter((p) => p.billId === bill.id).reduce((s, p) => s + cents(p.amount || 0), 0);
        const owed = cents(bill.amount) - paid;
        if (cents(item.amount) > owed) {
          throw new CheckError(`${name} has ${money(Math.max(owed, 0) / 100)} left to pay.`);
        }
        byVendor.set(bill.vendorId, [...(byVendor.get(bill.vendorId) ?? []), { bill, amount: item.amount }]);
      }

      const drafts: Draft[] = [...byVendor.entries()].map(([vendorId, paying]) => {
        const vendor = vendorById.get(vendorId)!;
        return {
          payee: vendor.name,
          vendorId,
          address: vendor.address ?? null,
          memo: text(paying.map((p) => p.bill.description).join(", "), 60) || null,
          amount: paying.reduce((s, p) => s + cents(p.amount), 0) / 100,
          lines: paying.map((p) => ({
            chartAccountId: p.bill.accountId!,
            fundId: p.bill.fundId ?? null,
            vendorId,
            amount: p.amount,
            memo: p.bill.description,
          })),
          stub: paying.map((p) => ({ description: p.bill.description, amount: p.amount })),
          billItems: paying.map((p) => ({ billId: p.bill.id, amount: p.amount })),
        };
      });
      for (const d of drafts) await checkAccounts(companyId, bank, d.lines);

      const numbers = await takeNumbers(trx, companyId, bank.id, drafts.length);
      const out: { checkId: string; transactionId: string }[] = [];
      for (const [i, draft] of drafts.entries()) {
        const made = await insertCheck(trx, user, bank.id, date, numbers[i]!, draft);
        for (const item of draft.billItems) {
          await trx.insert(billPayments).values({
            billId: item.billId,
            companyId,
            amount: item.amount,
            date: new Date(`${date}T12:00:00.000Z`),
            cashAccountId: bank.glAccountId,
            transactionId: made.transactionId,
            notes: `Check ${numbers[i]}`,
          });
        }
        out.push(made);
      }
      return out;
    });

    for (const item of items) await refreshBillStatus(companyId, item.billId);
    const warnings = await postChecks(req, bank.id, created.map((c) => c.transactionId), "Wrote");
    res.status(201).json({ checks: await listChecks(companyId, created.map((c) => c.checkId)), warnings });
  } catch (err) {
    fail(res, err, "pay bills");
  }
});

/** A check that can still be voided, with its register row. */
async function openCheck(companyId: string, checkId: string) {
  const { rows } = await pool.query(`SELECT * FROM printed_checks WHERE id = $1 AND company_id = $2`, [checkId, companyId]);
  const check = rows[0];
  if (!check) throw new CheckError("Check not found.", 404);
  if (check.status === "VOID") throw new CheckError("This check is already void.", 409);
  const [tx] = await db
    .select()
    .from(transactions)
    .where(and(eq(transactions.id, check.transaction_id), eq(transactions.companyId, companyId)));
  if (tx && !tx.isVoid) {
    if (tx.status === "CLEARED" || tx.status === "RECONCILED") {
      throw new CheckError("The register shows the bank has paid this check, so it can't be voided.", 409);
    }
    const closedUntil = await getClosedUntil(companyId);
    if (isInClosedPeriod(tx.date, closedUntil)) {
      throw new CheckError(`This period is locked through ${closedUntilLabel(closedUntil)}.`, 403, "PERIOD_LOCKED");
    }
  }
  return { check, tx };
}

function auditVoid(req: Request<any>, transactionId: string, description: string): void {
  const user = userOf(req);
  logAudit({
    req,
    companyId: user.companyId,
    userId: user.id,
    userEmail: user.email,
    userName: user.name,
    action: "VOID",
    entityType: "TRANSACTION",
    entityId: transactionId,
    description,
  });
}

router.post("/:id/void", ...write, async (req, res) => {
  try {
    const user = userOf(req);
    const { companyId } = user;
    const { check, tx } = await openCheck(companyId, req.params.id);
    const filedQuarter = await filedPaycheckMessage(companyId, String(check.transaction_id));
    if (filedQuarter) throw new CheckError(filedQuarter, 409, "FILED");
    if (tx && !tx.isVoid) {
      await db
        .update(transactions)
        .set({ isVoid: true, status: "VOID", updatedAt: new Date() })
        .where(and(eq(transactions.id, tx.id), eq(transactions.companyId, companyId)));
      await voidGlEntries(tx.id, companyId);
      await recomputeBankBalance(tx.bankAccountId, companyId);
    }
    await releaseCheck(companyId, check.transaction_id, user.id);
    auditVoid(req, check.transaction_id, `Voided check ${check.check_number} to ${check.payee}`);
    res.json({ success: true });
  } catch (err) {
    fail(res, err, "void");
  }
});

/** For a check that was spoiled: voids it and writes the same payment on the next number. */
router.post("/:id/reissue", ...write, async (req, res) => {
  try {
    const user = userOf(req);
    const { companyId } = user;
    const { check, tx } = await openCheck(companyId, req.params.id);
    if (!tx || tx.isVoid) throw new CheckError("This check's register entry is gone. Void it and write a new one.", 409);
    const splits = await db
      .select()
      .from(transactionSplits)
      .where(eq(transactionSplits.transactionId, tx.id))
      .orderBy(transactionSplits.sortOrder);
    const lines: CheckLine[] = tx.isSplit
      ? splits.map((s) => ({
          chartAccountId: s.chartAccountId!,
          fundId: s.fundId ?? null,
          vendorId: s.vendorId ?? tx.vendorId ?? null,
          amount: s.amount,
          memo: s.memo ?? null,
        }))
      : [{ chartAccountId: tx.chartAccountId!, fundId: tx.fundId ?? null, vendorId: tx.vendorId ?? null, amount: tx.amount, memo: null }];
    const bank = await bankFor(companyId, check.bank_account_id);
    await checkAccounts(companyId, bank, lines);
    const draft: Draft = {
      payee: check.payee,
      registerPayee: tx.payee,
      lineKind: tx.importLineKind,
      vendorId: tx.vendorId ?? null,
      address: check.address,
      memo: check.memo,
      amount: tx.amount,
      lines,
      stub: check.stub,
      billItems: [],
    };
    const date = tx.date.toISOString().slice(0, 10);

    const made = await db.transaction(async (trx) => {
      const [number] = await takeNumbers(trx, companyId, bank.id, 1);
      await trx
        .update(transactions)
        .set({ isVoid: true, status: "VOID", updatedAt: new Date() })
        .where(and(eq(transactions.id, tx.id), eq(transactions.companyId, companyId)));
      await trx.execute(sql`
        UPDATE printed_checks SET status = 'VOID', voided_by = ${user.id}, voided_at = NOW()
         WHERE id = ${check.id} AND company_id = ${companyId}`);
      const created = await insertCheck(trx, user, bank.id, date, number!, draft, check.id);
      // A paycheck now belongs to the replacement.
      await movePaycheck(trx, companyId, String(tx.id), String(created.transactionId));
      // The bills stay paid; their payments now belong to the replacement check.
      await trx
        .update(billPayments)
        .set({ transactionId: created.transactionId, notes: `Check ${number}` })
        .where(and(eq(billPayments.companyId, companyId), eq(billPayments.transactionId, tx.id)));
      return created;
    });

    await voidGlEntries(tx.id, companyId);
    auditVoid(req, tx.id, `Voided check ${check.check_number} to ${check.payee} to reissue it`);
    const warnings = await postChecks(req, bank.id, [made.transactionId], "Reissued");
    res.status(201).json({ checks: await listChecks(companyId, [made.checkId]), warnings });
  } catch (err) {
    fail(res, err, "reissue");
  }
});

export default router;
