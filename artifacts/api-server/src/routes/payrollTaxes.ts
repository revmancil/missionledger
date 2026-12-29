/**
 * Payroll tax deposits and Form 941 (Enterprise, finance access).
 *
 * MissionLedger never sends money or files anything. The church pays through EFTPS and files the
 * form; what is recorded here keeps the books, the due dates and the quarter's figures together.
 */
import crypto from "node:crypto";
import { Router } from "express";
import { db, pool, funds, transactions } from "@workspace/db";
import { and, eq, sql } from "drizzle-orm";
import { requireAuth, requireAdmin } from "../lib/auth";
import { requireEnterprise, requireFinanceAccess } from "../lib/entitlements";
import { logAudit } from "../lib/audit";
import { generateGlEntries, voidGlEntries } from "../lib/gl";
import { recomputeBankBalanceFromTransactions as recomputeBankBalance } from "../lib/bankBalance";
import { getClosedUntil, isInClosedPeriod, closedUntilLabel } from "../lib/periodLock";
import {
  depositDueDate, depositStatus, outsideTax, quarterOf, quarterPeriods, quarterReturn, returnDueDates, taxOwed,
  type OutsidePay,
} from "../lib/form941";
import { isQuarterFiled, quarterName } from "../lib/paychecks";
import { PayError } from "../lib/payrollTax";
import { CheckError, insertRegisterPayment, type Draft, type Trx } from "./checks";
import { loadFiler } from "./form1099";
import { count, fail, filed, isDay, loadSettings, money, payingBanks, text, userOf, type Settings } from "./payroll";

const router = Router();
router.use(requireAuth, requireAdmin, requireFinanceAccess, requireEnterprise);

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthName = (period: string) => `${MONTH_NAMES[Number(period.slice(5)) - 1]} ${period.slice(0, 4)}`;

/** The IRS counts days in Eastern time. */
const todayEastern = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());

const dollars = (c: number) => c / 100;

function readPeriod(value: unknown): string {
  const period = String(value ?? "");
  if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(period)) throw new PayError("Choose the month the taxes are for.");
  return period;
}

interface Deposit {
  id: string;
  period: string;
  /** Cents. */
  amount: number;
  date: string;
  confirmation: string | null;
  bankStatus: string | null;
}

/** Deposits that still count: their register row exists and isn't void. */
async function liveDeposits(companyId: string): Promise<Deposit[]> {
  const { rows } = await pool.query(
    `SELECT d.id, d.period, d.amount, to_char(d.deposit_date, 'YYYY-MM-DD') AS date, d.confirmation,
            t.transaction_status::text AS "bankStatus"
       FROM payroll_deposits d
       JOIN transactions t ON t.id::text = d.transaction_id AND t.company_id::text = d.company_id
      WHERE d.company_id = $1 AND t.is_void = FALSE
      ORDER BY d.deposit_date, d.created_at`,
    [companyId],
  );
  return rows as Deposit[];
}

async function outsidePay(companyId: string): Promise<Map<string, OutsidePay>> {
  const { rows } = await pool.query(`SELECT period, data FROM payroll_outside WHERE company_id = $1`, [companyId]);
  return new Map(rows.map((r: any) => [r.period as string, r.data as OutsidePay]));
}

/** What a month owes and what has been paid toward it, in cents. */
async function monthTotals(companyId: string, period: string) {
  const [paychecks, outside, deposits] = await Promise.all([
    filed(companyId, Number(period.slice(0, 4))), outsidePay(companyId), liveDeposits(companyId),
  ]);
  const other = outside.get(period);
  const owed = paychecks
    .filter((p) => !p.void && p.payDate.startsWith(period))
    .reduce((s, p) => s + taxOwed(p.amounts), other ? outsideTax(other) : 0);
  const paid = deposits.filter((d) => d.period === period).reduce((s, d) => s + d.amount, other?.deposited ?? 0);
  return { owed, paid };
}

/** The year's months and quarters, worked out from what is on file. */
async function yearFigures(companyId: string, year: number) {
  const [paychecks, outside, deposits, { rows: filings }] = await Promise.all([
    filed(companyId, year), outsidePay(companyId), liveDeposits(companyId),
    pool.query(
      `SELECT quarter, to_char(filed_date, 'YYYY-MM-DD') AS "filedDate", lines FROM payroll_filings
        WHERE company_id = $1 AND year = $2`,
      [companyId, year],
    ),
  ]);
  const live = paychecks.filter((p) => !p.void);
  const today = todayEastern();

  const months = [1, 2, 3, 4].flatMap((q) => quarterPeriods(year, q)).map((period) => {
    const other = outside.get(period);
    const owed = live.filter((p) => p.payDate.startsWith(period)).reduce((s, p) => s + taxOwed(p.amounts), other ? outsideTax(other) : 0);
    const paid = deposits.filter((d) => d.period === period).reduce((s, d) => s + d.amount, other?.deposited ?? 0);
    const dueDate = depositDueDate(period);
    return { period, label: monthName(period), owed, paid, dueDate, status: depositStatus(owed, paid, dueDate, today) };
  });

  const quarters = [1, 2, 3, 4].map((quarter) => {
    const onFile = filings.find((f: any) => f.quarter === quarter) as { filedDate: string; lines: ReturnType<typeof quarterReturn> } | undefined;
    // A filed quarter shows what was on the form when it was marked.
    const lines = onFile?.lines ?? quarterReturn({ year, quarter, paychecks: live, outside, deposits });
    return {
      quarter,
      ...returnDueDates(year, quarter),
      filedDate: onFile?.filedDate ?? null,
      // The first Form 941 is due only once there is tax or withholding to report.
      hasTax: lines.line3 > 0 || lines.line5aWages > 0 || lines.line5cWages > 0,
      hasPay: lines.line2 > 0 || lines.line12 > 0,
      lines,
    };
  });
  return { months, quarters, today, outside, deposits };
}

/** How far the taxes payable account is from what payroll says should be in it, in cents. */
async function booksDifference(companyId: string, settings: Settings): Promise<number> {
  if (!settings.taxesPayableAccountId) return 0;
  const [{ rows: paid }, deposits, { rows: ledger }] = await Promise.all([
    pool.query(
      `SELECT p.amounts FROM payroll_checks p
         JOIN transactions t ON t.id::text = p.transaction_id AND t.company_id::text = p.company_id
        WHERE p.company_id = $1 AND t.is_void = FALSE`,
      [companyId],
    ),
    liveDeposits(companyId),
    pool.query(
      `SELECT COALESCE(SUM(CASE WHEN entry_type::text = 'CREDIT' THEN amount ELSE -amount END), 0)::float8 AS balance
         FROM gl_entries WHERE company_id::text = $1 AND account_id::text = $2 AND is_void = FALSE`,
      [companyId, settings.taxesPayableAccountId],
    ),
  ]);
  const shared = settings.deductionsAccountId === settings.taxesPayableAccountId;
  const expected = paid.reduce(
    (s: number, r: any) => s + taxOwed(r.amounts) + (shared ? r.amounts.retirement + r.amounts.health + r.amounts.otherDeduction : 0),
    0,
  ) - deposits.reduce((s, d) => s + d.amount, 0);
  return Math.round(Number(ledger[0].balance) * 100) - expected;
}

const linesInDollars = (lines: ReturnType<typeof quarterReturn>) => ({
  ...Object.fromEntries(
    Object.entries(lines).map(([k, v]) => [k, typeof v === "number" && k !== "line1" ? dollars(v) : v]),
  ),
  months: lines.months.map(dollars),
});

router.get("/", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const year = Number(req.query.year) || Number(todayEastern().slice(0, 4));
    if (!Number.isInteger(year) || year < 2027 || year > 2100) throw new PayError("Choose a year from 2027.");
    const settings = await loadSettings(companyId);
    const [figures, difference, { filer }] = await Promise.all([
      yearFigures(companyId, year), booksDifference(companyId, settings), loadFiler(companyId),
    ]);
    const warnings: string[] = [];
    if (settings.semiweekly) {
      warnings.push("This church deposits twice a week. MissionLedger doesn't work out those dates or Schedule B yet, so the monthly due dates here don't apply.");
    }
    if (figures.months.some((m) => m.owed >= 10_000_000)) {
      warnings.push("Taxes reached $100,000 in a month. The IRS requires that deposit by the next business day.");
    }
    res.json({
      year,
      warnings,
      booksDifference: dollars(difference),
      employer: filer,
      months: figures.months.filter((m) => m.status !== "NONE").map((m) => ({ ...m, owed: dollars(m.owed), paid: dollars(m.paid) })),
      deposits: figures.deposits.filter((d) => d.period.startsWith(String(year))).map((d) => ({ ...d, label: monthName(d.period), amount: dollars(d.amount) })),
      quarters: figures.quarters.map((q) => ({ ...q, lines: linesInDollars(q.lines) })),
      outside: [...figures.outside].filter(([period]) => period.startsWith(String(year))).sort().map(([period, o]) => ({
        period,
        label: monthName(period),
        ...Object.fromEntries(Object.entries(o).map(([k, v]) => [k, k === "employees" ? v : dollars(v as number)])),
      })),
    });
  } catch (err) { fail(res, err, "taxes"); }
});

/** What needs attention soon: deposits and returns that are late or nearly due. */
router.get("/reminders", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const today = todayEastern();
    const year = Number(today.slice(0, 4));
    const soon = (day: string, days: number) => (Date.parse(day) - Date.parse(today)) / 86_400_000 <= days;
    const settings = await loadSettings(companyId);
    const reminders: { kind: "DEPOSIT" | "RETURN"; late: boolean; text: string }[] = [];
    for (const y of [year - 1, year].filter((y) => y >= 2027)) {
      const { months, quarters } = await yearFigures(companyId, y);
      for (const m of months) {
        if (settings.semiweekly || (m.status !== "DUE" && m.status !== "OVERDUE") || !soon(m.dueDate, 14)) continue;
        const owed = `$${dollars(m.owed - m.paid).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;
        reminders.push({
          kind: "DEPOSIT", late: m.status === "OVERDUE",
          text: `${owed} of payroll taxes for ${m.label} ${m.status === "OVERDUE" ? "was" : "is"} due to the IRS ${m.dueDate.slice(5, 7)}/${m.dueDate.slice(8)}/${m.dueDate.slice(0, 4)}.`,
        });
      }
      for (const q of quarters) {
        if (q.filedDate || !q.hasTax || !soon(q.due, 30)) continue;
        reminders.push({
          kind: "RETURN", late: today > q.due,
          text: `Form 941 for ${quarterName(y, q.quarter)} ${today > q.due ? "was" : "is"} due ${q.due.slice(5, 7)}/${q.due.slice(8)}/${q.due.slice(0, 4)}.`,
        });
      }
    }
    res.json(reminders);
  } catch (err) { fail(res, err, "reminders"); }
});

// ── Deposits ────────────────────────────────────────────────────────────────

router.post("/deposits", async (req, res) => {
  try {
    const user = userOf(req);
    const { companyId } = user;
    const period = readPeriod(req.body?.period);
    const amount = money(req.body?.amount, "Amount");
    if (!amount) throw new PayError("Enter the amount paid.");
    const date = req.body?.date;
    if (!isDay(date)) throw new PayError("Enter the date it was paid.");
    const confirmation = text(req.body?.confirmation, 40);

    const settings = await loadSettings(companyId);
    if (!settings.bankAccountId || !settings.taxesPayableAccountId) {
      throw new PayError("Choose the bank account and the payroll taxes payable account under Setup.");
    }
    const bank = (await payingBanks(companyId)).find((b) => String(b.id) === settings.bankAccountId);
    if (!bank?.glAccountId) throw new PayError("The payroll bank account needs a ledger account. Set it under Bank Accounts.");
    if (settings.fundId && !(await db.select().from(funds).where(eq(funds.companyId, companyId))).some((f) => String(f.id) === settings.fundId)) {
      throw new PayError("The payroll fund no longer exists. Check Setup.");
    }
    const closedUntil = await getClosedUntil(companyId);
    if (isInClosedPeriod(`${date}T12:00:00.000Z`, closedUntil)) {
      throw new CheckError(`This period is locked through ${closedUntilLabel(closedUntil)}.`, 403, "PERIOD_LOCKED");
    }

    const id = crypto.randomUUID();
    const transactionId = await db.transaction(async (trx: Trx) => {
      // The same lock as a payday, so two clicks can't both record the month.
      await trx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${companyId}, 43))`);
      const { owed, paid } = await monthTotals(companyId, period);
      if (amount > owed - paid && req.body?.confirmOver !== true) {
        const left = `$${dollars(Math.max(0, owed - paid)).toFixed(2)}`;
        throw new CheckError(`Only ${left} is still owed for ${monthName(period)}. Record this amount anyway?`, 409, "OVER");
      }
      const memo = `Payroll taxes for ${monthName(period)}${confirmation ? `, confirmation ${confirmation}` : ""}`;
      const draft: Draft = {
        payee: "IRS tax deposit",
        lineKind: "PAYROLL_TAX",
        vendorId: null,
        address: null,
        memo,
        amount: dollars(amount),
        lines: [{ chartAccountId: settings.taxesPayableAccountId!, fundId: settings.fundId ?? null, vendorId: null, amount: dollars(amount), memo }],
        stub: [],
        billItems: [],
      };
      const row = String(await insertRegisterPayment(trx, companyId, String(bank.id), date, null, draft));
      await trx.execute(sql`
        INSERT INTO payroll_deposits (id, company_id, period, amount, deposit_date, confirmation, transaction_id, created_by)
        VALUES (${id}, ${companyId}, ${period}, ${amount}, ${date}, ${confirmation || null}, ${row}, ${user.id})`);
      return row;
    });

    const posted = await generateGlEntries(transactionId, companyId).catch((e) => {
      console.error("[payroll] posting error:", (e as Error).message);
      return undefined;
    });
    await recomputeBankBalance(String(bank.id), companyId).catch((e) => console.error("[payroll] balance error:", (e as Error).message));
    logAudit({
      req, companyId, userId: user.id, userEmail: user.email, userName: user.name, action: "CREATE",
      entityType: "TRANSACTION", entityId: transactionId, description: `Recorded a payroll tax deposit for ${monthName(period)}`,
    });
    res.status(201).json({
      id,
      warnings: posted?.posted ? [] : ["The deposit was saved but didn't post to the books. Void it and record it again."],
    });
  } catch (err) { fail(res, err, "deposit"); }
});

router.post("/deposits/void", async (req, res) => {
  try {
    const user = userOf(req);
    const { companyId } = user;
    const { rows } = await pool.query(
      `SELECT transaction_id AS "transactionId" FROM payroll_deposits WHERE company_id = $1 AND id = $2`,
      [companyId, String(req.body?.id ?? "")],
    );
    const [tx] = rows[0]
      ? await db.select().from(transactions).where(and(eq(transactions.id, rows[0].transactionId), eq(transactions.companyId, companyId)))
      : [];
    if (!tx || tx.isVoid) return void res.status(404).json({ error: "That deposit wasn't found." });
    if (tx.status === "CLEARED" || tx.status === "RECONCILED") {
      throw new CheckError("The register shows the bank has paid this deposit, so it can't be voided.", 409);
    }
    const closedUntil = await getClosedUntil(companyId);
    if (isInClosedPeriod(tx.date, closedUntil)) {
      throw new CheckError(`This period is locked through ${closedUntilLabel(closedUntil)}.`, 403, "PERIOD_LOCKED");
    }
    await db.update(transactions).set({ isVoid: true, status: "VOID", updatedAt: new Date() })
      .where(and(eq(transactions.id, tx.id), eq(transactions.companyId, companyId)));
    await voidGlEntries(String(tx.id), companyId);
    await recomputeBankBalance(tx.bankAccountId, companyId);
    logAudit({
      req, companyId, userId: user.id, userEmail: user.email, userName: user.name, action: "VOID",
      entityType: "TRANSACTION", entityId: String(tx.id), description: "Voided a payroll tax deposit",
    });
    res.json({ success: true });
  } catch (err) { fail(res, err, "deposit void"); }
});

// ── Pay made outside MissionLedger ──────────────────────────────────────────

const OUTSIDE_MONEY = [
  ["wages", "Wages"], ["federalTax", "Income tax withheld"], ["socialSecurityWages", "Social Security wages"],
  ["medicareWages", "Medicare wages"], ["additionalMedicareWages", "Additional Medicare wages"], ["deposited", "Already deposited"],
] as const;

router.put("/outside", async (req, res) => {
  try {
    const user = userOf(req);
    const { companyId } = user;
    const period = readPeriod(req.body?.period);
    const year = Number(period.slice(0, 4));
    const quarter = quarterOf(`${period}-01`);
    if (await isQuarterFiled(companyId, year, quarter)) {
      throw new CheckError(`Form 941 for ${quarterName(year, quarter)} is marked as filed.`, 409, "FILED");
    }
    const data = {
      employees: Math.floor(count(req.body?.employees, "People", 10000)),
      ...Object.fromEntries(OUTSIDE_MONEY.map(([key, label]) => [key, money(req.body?.[key], label)])),
    };
    if (Object.values(data).every((v) => !v)) {
      await pool.query(`DELETE FROM payroll_outside WHERE company_id = $1 AND period = $2`, [companyId, period]);
    } else {
      await pool.query(
        `INSERT INTO payroll_outside (company_id, period, data) VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (company_id, period) DO UPDATE SET data = $3::jsonb`,
        [companyId, period, JSON.stringify(data)],
      );
    }
    logAudit({
      req, companyId, userId: user.id, userEmail: user.email, userName: user.name, action: "UPDATE",
      entityType: "COMPANY", entityId: companyId, description: `Changed pay made outside MissionLedger for ${monthName(period)}`,
    });
    res.json({ success: true });
  } catch (err) { fail(res, err, "outside pay"); }
});

// ── Marking a quarter filed ─────────────────────────────────────────────────

function readQuarter(body: any) {
  const year = Number(body?.year);
  const quarter = Number(body?.quarter);
  if (!Number.isInteger(year) || year < 2027 || year > 2100 || ![1, 2, 3, 4].includes(quarter)) {
    throw new PayError("Choose a quarter.");
  }
  return { year, quarter };
}

router.post("/filed", async (req, res) => {
  try {
    const user = userOf(req);
    const { companyId } = user;
    const { year, quarter } = readQuarter(req.body);
    const filedDate = req.body?.filedDate;
    const last = quarterPeriods(year, quarter)[2]!;
    const end = new Date(Date.UTC(year, quarter * 3, 0)).toISOString().slice(0, 10);
    if (!isDay(filedDate) || filedDate <= end) {
      throw new PayError(`Enter the date it was filed. The quarter runs through ${monthName(last)}, so that is after it.`);
    }
    await db.transaction(async (trx: Trx) => {
      await trx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${companyId}, 43))`);
      if (await isQuarterFiled(companyId, year, quarter)) return;
      const { quarters } = await yearFigures(companyId, year);
      await trx.execute(sql`
        INSERT INTO payroll_filings (company_id, year, quarter, filed_date, lines, filed_by)
        VALUES (${companyId}, ${year}, ${quarter}, ${filedDate}, ${JSON.stringify(quarters[quarter - 1]!.lines)}::jsonb, ${user.id})`);
    });
    logAudit({
      req, companyId, userId: user.id, userEmail: user.email, userName: user.name, action: "UPDATE",
      entityType: "COMPANY", entityId: companyId, description: `Marked Form 941 filed for ${quarterName(year, quarter)}`,
    });
    res.json({ success: true });
  } catch (err) { fail(res, err, "mark filed"); }
});

router.post("/unfiled", async (req, res) => {
  try {
    const user = userOf(req);
    const { companyId } = user;
    const { year, quarter } = readQuarter(req.body);
    await pool.query(`DELETE FROM payroll_filings WHERE company_id = $1 AND year = $2 AND quarter = $3`, [companyId, year, quarter]);
    logAudit({
      req, companyId, userId: user.id, userEmail: user.email, userName: user.name, action: "UPDATE",
      entityType: "COMPANY", entityId: companyId, description: `Unmarked Form 941 for ${quarterName(year, quarter)}`,
    });
    res.json({ success: true });
  } catch (err) { fail(res, err, "unmark filed"); }
});

export default router;
