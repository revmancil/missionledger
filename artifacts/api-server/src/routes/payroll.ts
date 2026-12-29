/**
 * Payroll: staff, paydays and federal taxes (Enterprise, finance access).
 *
 * Each paycheck is one bank register payment for the net pay, split into what it cost and what is
 * still owed to the IRS and others. The register and books show "Paycheck"; names appear only here
 * and on the printed check. A paycheck whose register row is void is void.
 */
import crypto from "node:crypto";
import { Router, type Request, type Response } from "express";
import {
  db, pool, bankAccounts, chartOfAccounts, companies, funds, transactions,
} from "@workspace/db";
import { and, eq, sql } from "drizzle-orm";
import { requireAuth, requireAdmin, type AuthUser } from "../lib/auth";
import { requireEnterprise, requireFinanceAccess } from "../lib/entitlements";
import { logAudit } from "../lib/audit";
import { generateGlEntries, voidGlEntries } from "../lib/gl";
import { recomputeBankBalanceFromTransactions as recomputeBankBalance } from "../lib/bankBalance";
import { getClosedUntil, isInClosedPeriod, closedUntilLabel } from "../lib/periodLock";
import { releaseCheck, writtenCheckFor } from "../lib/checks";
import { filedQuarterMessage } from "../lib/paychecks";
import { encryptSecret, isEncryptionConfigured } from "../lib/secretBox";
import { maskStoredTaxId } from "../lib/taxId";
import { TAX_YEARS, PayError, figuresFor, paycheck, type PayInput, type PayProfile, type PaycheckAmounts } from "../lib/payrollTax";
import {
  CheckError, insertCheck, insertRegisterPayment, takeNumbers, type CheckLine, type Draft, type Trx,
} from "./checks";

const router = Router();
router.use(requireAuth, requireAdmin, requireFinanceAccess, requireEnterprise);

export const userOf = (req: Request<any>) => (req as any).user as AuthUser;

export function fail(res: Response, err: unknown, what: string): void {
  if (err instanceof CheckError) return void res.status(err.status).json({ error: err.message, code: err.code });
  if (err instanceof PayError) return void res.status(400).json({ error: err.message });
  console.error(`[payroll] ${what} failed:`, (err as Error).message);
  res.status(500).json({ error: "Internal server error" });
}

// ── Reading what was typed ──────────────────────────────────────────────────

export const text = (value: unknown, max: number) => String(value ?? "").trim().slice(0, max);

export const isDay = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);

/** Dollars as typed, to whole cents. */
export function money(value: unknown, label: string): number {
  if (value === undefined || value === null || value === "") return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 10_000_000 || Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) {
    throw new PayError(`${label} must be zero or more, in dollars and cents.`);
  }
  return Math.round(n * 100);
}

export function count(value: unknown, label: string, most: number): number {
  const n = Number(value || 0);
  if (!Number.isFinite(n) || n < 0 || n > most) throw new PayError(`${label} must be between 0 and ${most}.`);
  return Math.round(n * 100) / 100;
}

function choice<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (!allowed.includes(value as T)) throw new PayError(`Choose ${label}.`);
  return value as T;
}

// ── Settings ────────────────────────────────────────────────────────────────

export interface Settings {
  bankAccountId?: string;
  wagesAccountId?: string;
  housingAccountId?: string;
  reimbursementAccountId?: string;
  employerTaxAccountId?: string;
  taxesPayableAccountId?: string;
  deductionsAccountId?: string;
  fundId?: string;
  elected8274?: boolean;
  /** The IRS has the church on the twice-a-week deposit schedule. */
  semiweekly?: boolean;
}

const ACCOUNT_SETTINGS = [
  ["wagesAccountId", "EXPENSE", "Wages"],
  ["housingAccountId", "EXPENSE", "Housing allowance"],
  ["reimbursementAccountId", "EXPENSE", "Reimbursements"],
  ["employerTaxAccountId", "EXPENSE", "Employer payroll taxes"],
  ["taxesPayableAccountId", "LIABILITY", "Payroll taxes payable"],
  ["deductionsAccountId", "LIABILITY", "Deductions payable"],
] as const;

export async function loadSettings(companyId: string): Promise<Settings> {
  const { rows } = await pool.query(`SELECT data FROM payroll_settings WHERE company_id = $1`, [companyId]);
  return (rows[0]?.data ?? {}) as Settings;
}

async function activeAccounts(companyId: string) {
  const rows = await db.select().from(chartOfAccounts).where(eq(chartOfAccounts.companyId, companyId));
  return rows
    .filter((a) => a.isActive !== false && (a.type === "EXPENSE" || a.type === "LIABILITY"))
    .map((a) => ({ id: String(a.id), code: a.code, name: a.name, type: a.type as "EXPENSE" | "LIABILITY" }))
    .sort((a, b) => a.code.localeCompare(b.code));
}

export async function payingBanks(companyId: string) {
  const rows = await db.select().from(bankAccounts).where(eq(bankAccounts.companyId, companyId));
  return rows.filter((b) => !/credit/i.test(b.accountType));
}

router.get("/setup", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const [settings, accounts, banks, fundRows] = await Promise.all([
      loadSettings(companyId), activeAccounts(companyId), payingBanks(companyId),
      db.select().from(funds).where(eq(funds.companyId, companyId)),
    ]);
    res.json({
      settings, accounts,
      banks: banks.map((b) => ({ id: String(b.id), name: b.name })),
      funds: fundRows.map((f) => ({ id: String(f.id), name: f.name })),
      taxYears: Object.keys(TAX_YEARS).map(Number),
      canStoreNumbers: isEncryptionConfigured(),
    });
  } catch (err) { fail(res, err, "setup"); }
});

router.put("/settings", async (req, res) => {
  try {
    const user = userOf(req);
    const { companyId } = user;
    const body = req.body ?? {};
    const [accounts, banks, fundRows] = await Promise.all([
      activeAccounts(companyId), payingBanks(companyId), db.select().from(funds).where(eq(funds.companyId, companyId)),
    ]);
    const next: Settings = { elected8274: body.elected8274 === true, semiweekly: body.semiweekly === true };
    for (const [key, type, label] of ACCOUNT_SETTINGS) {
      if (!body[key]) continue;
      const account = accounts.find((a) => a.id === String(body[key]));
      if (!account || account.type !== type) {
        throw new PayError(`${label} needs ${type === "EXPENSE" ? "an expense" : "a liability"} account.`);
      }
      next[key] = account.id;
    }
    if (body.bankAccountId) {
      const bank = banks.find((b) => String(b.id) === String(body.bankAccountId));
      if (!bank) throw new PayError("Choose a bank account to pay from.");
      next.bankAccountId = String(bank.id);
    }
    if (body.fundId) {
      if (!fundRows.some((f) => String(f.id) === String(body.fundId))) throw new PayError("That fund wasn't found.");
      next.fundId = String(body.fundId);
    }
    await pool.query(
      `INSERT INTO payroll_settings (company_id, data) VALUES ($1, $2::jsonb)
       ON CONFLICT (company_id) DO UPDATE SET data = $2::jsonb`,
      [companyId, JSON.stringify(next)],
    );
    logAudit({
      req, companyId, userId: user.id, userEmail: user.email, userName: user.name, action: "UPDATE",
      entityType: "COMPANY", entityId: companyId, description: "Changed payroll setup",
    });
    res.json({ success: true });
  } catch (err) { fail(res, err, "settings"); }
});

// ── Staff ───────────────────────────────────────────────────────────────────

/** Amounts in cents. */
interface Profile extends PayProfile {
  firstName: string;
  lastName: string;
  address: string;
  expenseAccountId: string;
  paymentMethod: "CHECK" | "OTHER";
  bankType: "CHECKING" | "SAVINGS";
  priorYear: number;
  priorSocialSecurityWages: number;
  priorMedicareWages: number;
}

interface Employee {
  id: string;
  profile: Profile;
  ssn: string | null;
  bank_routing: string | null;
  bank_account: string | null;
  active: boolean;
}

const MONEY_FIELDS = [
  ["payRate", "Pay"], ["housingAllowance", "Housing allowance"], ["dependentsCredit", "Dependents amount"],
  ["otherIncome", "Other income"], ["deductions", "Deductions"], ["extraWithholding", "Extra withholding"],
  ["retirement", "403(b)"], ["health", "Health deduction"], ["otherDeduction", "Other deduction"],
  ["priorSocialSecurityWages", "Social Security wages paid earlier"], ["priorMedicareWages", "Medicare wages paid earlier"],
] as const;

async function readProfile(companyId: string, body: any): Promise<Profile> {
  const firstName = text(body.firstName, 60);
  const lastName = text(body.lastName, 60);
  if (!firstName || !lastName) throw new PayError("Enter a first and last name.");
  const amounts = Object.fromEntries(MONEY_FIELDS.map(([key, label]) => [key, money(body[key], label)])) as
    Record<(typeof MONEY_FIELDS)[number][0], number>;
  if (!amounts.payRate) throw new PayError("Enter the pay.");
  const workerType = choice(body.workerType, ["STAFF", "MINISTER"] as const, "staff or minister");
  const expenseAccountId = text(body.expenseAccountId, 60);
  if (expenseAccountId && !(await activeAccounts(companyId)).some((a) => a.id === expenseAccountId && a.type === "EXPENSE")) {
    throw new PayError("Choose an expense account for this person's pay.");
  }
  return {
    ...amounts,
    firstName,
    lastName,
    address: text(body.address, 200),
    workerType,
    housingAllowance: workerType === "MINISTER" ? amounts.housingAllowance : 0,
    payType: choice(body.payType, ["SALARY", "HOURLY"] as const, "salary or hourly"),
    payFrequency: choice(body.payFrequency, ["WEEKLY", "BIWEEKLY", "SEMIMONTHLY", "MONTHLY"] as const, "how often this person is paid"),
    w4Version: choice(body.w4Version, ["NEW", "OLD", "NONE"] as const, "which W-4 is on file"),
    filingStatus: choice(body.filingStatus, ["SINGLE", "MARRIED", "HOH"] as const, "a filing status"),
    multipleJobs: body.multipleJobs === true,
    allowances: Math.floor(count(body.allowances, "Allowances", 99)),
    exempt: body.exempt === true,
    withholdIncomeTax: workerType === "MINISTER" && body.withholdIncomeTax === true,
    expenseAccountId,
    paymentMethod: choice(body.paymentMethod, ["CHECK", "OTHER"] as const, "how this person is paid"),
    bankType: body.bankType === "SAVINGS" ? "SAVINGS" : "CHECKING",
    priorYear: Math.floor(count(body.priorYear, "Year", 2100)),
  };
}

const validRouting = (s: string) =>
  /^\d{9}$/.test(s) && (3 * (+s[0]! + +s[3]! + +s[6]!) + 7 * (+s[1]! + +s[4]! + +s[7]!) + (+s[2]! + +s[5]! + +s[8]!)) % 10 === 0;

/** The numbers typed this time, encrypted. A blank one leaves what is on file alone. */
function readSecrets(body: any) {
  const ssn = text(body.ssn, 20).replace(/[\s-]/g, "");
  const routing = text(body.bankRouting, 20).replace(/[\s-]/g, "");
  const account = text(body.bankAccount, 30).replace(/[\s-]/g, "");
  if (ssn && !/^\d{9}$/.test(ssn)) throw new PayError("A Social Security number has nine digits.");
  if (routing && !validRouting(routing)) throw new PayError("That routing number isn't valid. Check it against a voided check.");
  if (account && !/^\d{4,17}$/.test(account)) throw new PayError("A bank account number has 4 to 17 digits.");
  if ((ssn || routing || account) && !isEncryptionConfigured()) {
    throw new CheckError("This server isn't set up to store these numbers safely yet.", 503);
  }
  const lock = (value: string) => (value ? encryptSecret(value, { required: true }) : null);
  return { ssn: lock(ssn), routing: lock(routing), account: lock(account) };
}

const dollars = (c: number) => c / 100;

function publicEmployee(row: Employee) {
  const profile: Record<string, unknown> = { ...row.profile };
  for (const [key] of MONEY_FIELDS) profile[key] = dollars(row.profile[key]);
  return {
    ...profile,
    id: row.id,
    active: row.active,
    ssnOnFile: maskStoredTaxId(row.ssn),
    routingOnFile: maskStoredTaxId(row.bank_routing),
    accountOnFile: maskStoredTaxId(row.bank_account),
  };
}

async function employees(companyId: string): Promise<Employee[]> {
  const { rows } = await pool.query(
    `SELECT id, profile, ssn, bank_routing, bank_account, active FROM payroll_employees WHERE company_id = $1`,
    [companyId],
  );
  return (rows as Employee[]).sort((a, b) =>
    `${a.profile.lastName} ${a.profile.firstName}`.localeCompare(`${b.profile.lastName} ${b.profile.firstName}`));
}

router.get("/employees", async (req, res) => {
  try {
    res.json((await employees(userOf(req).companyId)).map(publicEmployee));
  } catch (err) { fail(res, err, "staff list"); }
});

function auditStaff(req: Request<any>, id: string, description: string): void {
  const user = userOf(req);
  logAudit({
    req, companyId: user.companyId, userId: user.id, userEmail: user.email, userName: user.name,
    action: "UPDATE", entityType: "COMPANY", entityId: id, description,
  });
}

router.post("/employees", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const profile = await readProfile(companyId, req.body ?? {});
    const secrets = readSecrets(req.body ?? {});
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO payroll_employees (id, company_id, profile, ssn, bank_routing, bank_account)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6)`,
      [id, companyId, JSON.stringify(profile), secrets.ssn, secrets.routing, secrets.account],
    );
    auditStaff(req, id, `Added ${profile.firstName} ${profile.lastName} to payroll`);
    res.status(201).json({ id });
  } catch (err) { fail(res, err, "add staff"); }
});

router.put("/employees/:id", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const profile = await readProfile(companyId, req.body ?? {});
    const secrets = readSecrets(req.body ?? {});
    const { rowCount } = await pool.query(
      `UPDATE payroll_employees
          SET profile = $3::jsonb, active = $4, ssn = COALESCE($5, ssn),
              bank_routing = COALESCE($6, bank_routing), bank_account = COALESCE($7, bank_account)
        WHERE company_id = $1 AND id = $2`,
      [companyId, req.params.id, JSON.stringify(profile), req.body?.active !== false, secrets.ssn, secrets.routing, secrets.account],
    );
    if (!rowCount) return void res.status(404).json({ error: "That person wasn't found." });
    auditStaff(req, req.params.id, `Changed payroll details for ${profile.firstName} ${profile.lastName}`);
    res.json({ success: true });
  } catch (err) { fail(res, err, "change staff"); }
});

// ── Paychecks on file ───────────────────────────────────────────────────────

interface Filed {
  id: string;
  runId: string;
  employeeId: string;
  employeeName: string;
  payDate: string;
  periodStart: string;
  periodEnd: string;
  amounts: PaycheckAmounts;
  transactionId: string;
  checkNumber: string | null;
  bankStatus: string | null;
  void: boolean;
}

/** One year's paychecks, oldest first. */
export async function filed(companyId: string, year: number): Promise<Filed[]> {
  const { rows } = await pool.query(
    `SELECT p.id, p.run_id AS "runId", p.employee_id AS "employeeId", p.employee_name AS "employeeName",
            to_char(p.pay_date, 'YYYY-MM-DD') AS "payDate", to_char(p.period_start, 'YYYY-MM-DD') AS "periodStart",
            to_char(p.period_end, 'YYYY-MM-DD') AS "periodEnd", p.amounts, p.transaction_id AS "transactionId",
            t.check_number AS "checkNumber", t.transaction_status::text AS "bankStatus",
            (t.id IS NULL OR t.is_void) AS "void"
       FROM payroll_checks p
       LEFT JOIN transactions t ON t.id::text = p.transaction_id AND t.company_id::text = p.company_id
      WHERE p.company_id = $1 AND p.pay_date >= $2 AND p.pay_date <= $3
      ORDER BY p.pay_date, p.created_at, p.employee_name`,
    [companyId, `${year}-01-01`, `${year}-12-31`],
  );
  return rows as Filed[];
}

// ── A payday ────────────────────────────────────────────────────────────────

interface Payday {
  payDate: string;
  periodStart: string;
  periodEnd: string;
  lines: { employee: Employee; input: PayInput; amounts: PaycheckAmounts; repeat: boolean }[];
}

async function calculate(companyId: string, body: any): Promise<Payday> {
  const { payDate, periodStart, periodEnd, entries } = body ?? {};
  if (!isDay(payDate) || !isDay(periodStart) || !isDay(periodEnd)) throw new PayError("Enter the pay date and pay period.");
  if (periodEnd < periodStart) throw new PayError("The pay period ends before it starts.");
  const year = Number(payDate.slice(0, 4));
  figuresFor(year);
  const locked = await filedQuarterMessage(companyId, payDate);
  if (locked) throw new CheckError(locked, 409, "FILED");
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 200) throw new PayError("Choose who is being paid.");

  const [staff, settings, earlier] = await Promise.all([employees(companyId), loadSettings(companyId), filed(companyId, year)]);
  const live = earlier.filter((p) => !p.void);
  const seen = new Set<string>();
  const lines = entries.map((entry: any) => {
    const employee = staff.find((e) => e.id === entry?.employeeId);
    if (!employee || !employee.active) throw new PayError("One of the people chosen isn't on payroll anymore.");
    if (seen.has(employee.id)) throw new PayError("The same person is listed twice.");
    seen.add(employee.id);
    const p = employee.profile;
    const name = `${p.firstName} ${p.lastName}`;
    const input: PayInput = {
      hours: count(entry.hours, "Hours", 744),
      overtimeHours: count(entry.overtimeHours, "Overtime hours", 744),
      extraPay: money(entry.extraPay, "Extra pay"),
      reimbursement: money(entry.reimbursement, "Reimbursement"),
    };
    const mine = live.filter((x) => x.employeeId === employee.id);
    const prior = p.priorYear === year;
    const toDate = {
      socialSecurityWages: mine.reduce((s, x) => s + x.amounts.socialSecurityWages, prior ? p.priorSocialSecurityWages : 0),
      medicareWages: mine.reduce((s, x) => s + x.amounts.medicareWages, prior ? p.priorMedicareWages : 0),
    };
    try {
      return {
        employee, input,
        amounts: paycheck(year, p, input, toDate, settings.elected8274 === true),
        repeat: mine.some((x) => x.periodStart <= periodEnd && x.periodEnd >= periodStart),
      };
    } catch (err) {
      if (err instanceof PayError) throw new PayError(`${name}: ${err.message}`);
      throw err;
    }
  });
  return { payDate, periodStart, periodEnd, lines };
}

const inDollars = (amounts: PaycheckAmounts) =>
  Object.fromEntries(Object.entries(amounts).map(([k, v]) => [k, dollars(v as number)])) as unknown as PaycheckAmounts;

router.post("/preview", async (req, res) => {
  try {
    const day = await calculate(userOf(req).companyId, req.body);
    res.json({
      checks: day.lines.map((l) => ({
        employeeId: l.employee.id,
        name: `${l.employee.profile.firstName} ${l.employee.profile.lastName}`,
        method: l.employee.profile.paymentMethod,
        alreadyPaid: l.repeat,
        amounts: inDollars(l.amounts),
      })),
      net: dollars(day.lines.reduce((s, l) => s + l.amounts.net, 0)),
    });
  } catch (err) { fail(res, err, "preview"); }
});

const us = (d: string) => `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`;

/** The register split: what the pay cost, less what is held back and still to be paid out. */
function ledgerLines(settings: Settings, employee: Employee, a: PaycheckAmounts): CheckLine[] {
  const fundId = settings.fundId ?? null;
  const lines: CheckLine[] = [];
  const add = (accountId: string | undefined, cents: number, memo: string, label: string) => {
    if (!cents) return;
    if (!accountId) throw new PayError(`Choose the ${label} account under Setup.`);
    lines.push({ chartAccountId: accountId, fundId, vendorId: null, amount: dollars(cents), memo });
  };
  const wages = employee.profile.expenseAccountId || settings.wagesAccountId;
  add(wages, a.gross, "Payroll: wages", "wages");
  add(settings.housingAccountId || wages, a.housing, "Payroll: housing allowance", "housing allowance");
  add(settings.reimbursementAccountId, a.reimbursement, "Payroll: reimbursement", "reimbursements");
  const employer = a.employerSocialSecurity + a.employerMedicare;
  add(settings.employerTaxAccountId, employer, "Payroll: employer taxes", "employer payroll taxes");
  add(settings.taxesPayableAccountId, -(a.federalTax + a.socialSecurity + a.medicare + employer), "Payroll: federal taxes owed", "payroll taxes payable");
  add(settings.deductionsAccountId, -(a.retirement + a.health + a.otherDeduction), "Payroll: deductions owed", "deductions payable");
  return lines;
}

/** What is printed beside the check. */
function stubLines(a: PaycheckAmounts): { description: string; amount: number }[] {
  return ([
    ["Pay", a.base], ["Overtime", a.overtime], ["Extra pay", a.extra], ["Housing allowance", a.housing],
    ["Reimbursement", a.reimbursement], ["Federal income tax", -a.federalTax], ["Social Security", -a.socialSecurity],
    ["Medicare", -a.medicare], ["403(b)", -a.retirement], ["Health", -a.health], ["Other deduction", -a.otherDeduction],
  ] as const).filter(([, c]) => c !== 0).map(([description, c]) => ({ description, amount: dollars(c) }));
}

router.post("/runs", async (req, res) => {
  try {
    const user = userOf(req);
    const { companyId } = user;
    const settings = await loadSettings(companyId);
    if (!settings.bankAccountId) throw new PayError("Choose the bank account payroll is paid from, under Setup.");
    const bank = (await payingBanks(companyId)).find((b) => String(b.id) === settings.bankAccountId);
    if (!bank?.glAccountId) throw new PayError("The payroll bank account needs a ledger account. Set it under Bank Accounts.");
    const known = new Set((await activeAccounts(companyId)).map((a) => a.id));
    const runId = crypto.randomUUID();

    const made = await db.transaction(async (trx: Trx) => {
      // One payday at a time, so year-to-date limits and repeat warnings see each other.
      await trx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${companyId}, 43))`);
      const day = await calculate(companyId, req.body);
      const closedUntil = await getClosedUntil(companyId);
      if (isInClosedPeriod(`${day.payDate}T12:00:00.000Z`, closedUntil)) {
        throw new CheckError(`This period is locked through ${closedUntilLabel(closedUntil)}.`, 403, "PERIOD_LOCKED");
      }
      if (Math.round(Number(req.body?.expectedNet) * 100) !== day.lines.reduce((s, l) => s + l.amounts.net, 0)) {
        throw new CheckError("The amounts changed since you looked at them. Calculate again.", 409, "CHANGED");
      }
      if (req.body?.confirmRepeat !== true) {
        const again = day.lines.filter((l) => l.repeat).map((l) => `${l.employee.profile.firstName} ${l.employee.profile.lastName}`);
        if (again.length) throw new CheckError(`Already paid for some of this period: ${again.join(", ")}. Pay again?`, 409, "ALREADY_PAID");
      }

      const printed = day.lines.filter((l) => l.employee.profile.paymentMethod === "CHECK");
      const numbers = printed.length ? await takeNumbers(trx, companyId, String(bank.id), printed.length) : [];
      const memo = `Pay period ${us(day.periodStart)} to ${us(day.periodEnd)}`;
      const transactionIds: string[] = [];
      const checkIds: string[] = [];

      for (const line of day.lines) {
        const p = line.employee.profile;
        const name = `${p.firstName} ${p.lastName}`;
        const lines = ledgerLines(settings, line.employee, line.amounts);
        if (lines.some((l) => !known.has(l.chartAccountId))) throw new PayError("A payroll account is no longer active. Check Setup.");
        const draft: Draft = {
          payee: name,
          registerPayee: "Paycheck",
          lineKind: "PAYROLL",
          vendorId: null,
          address: p.address || null,
          memo,
          amount: dollars(line.amounts.net),
          lines,
          stub: stubLines(line.amounts),
          billItems: [],
        };
        let transactionId: string;
        if (p.paymentMethod === "CHECK") {
          const check = await insertCheck(trx, user, String(bank.id), day.payDate, numbers[checkIds.length]!, draft);
          checkIds.push(check.checkId);
          transactionId = String(check.transactionId);
        } else {
          transactionId = String(await insertRegisterPayment(trx, companyId, String(bank.id), day.payDate, null, draft));
        }
        transactionIds.push(transactionId);
        await trx.execute(sql`
          INSERT INTO payroll_checks
            (id, company_id, run_id, employee_id, employee_name, pay_date, period_start, period_end, amounts, transaction_id, created_by)
          VALUES
            (${crypto.randomUUID()}, ${companyId}, ${runId}, ${line.employee.id}, ${name}, ${day.payDate},
             ${day.periodStart}, ${day.periodEnd}, ${JSON.stringify(line.amounts)}::jsonb, ${transactionId}, ${user.id})`);
      }
      return { transactionIds, checkIds, payDate: day.payDate };
    });

    const warnings: string[] = [];
    for (const id of made.transactionIds) {
      const result = await generateGlEntries(id, companyId).catch((e) => {
        console.error("[payroll] posting error:", (e as Error).message);
        return undefined;
      });
      if (!result?.posted) warnings.push("A paycheck was saved but didn't post to the books. Void it and pay it again.");
    }
    await recomputeBankBalance(String(bank.id), companyId).catch((e) => console.error("[payroll] balance error:", (e as Error).message));
    logAudit({
      req, companyId, userId: user.id, userEmail: user.email, userName: user.name, action: "CREATE",
      entityType: "TRANSACTION", entityId: runId,
      description: `Ran payroll dated ${us(made.payDate)}: ${made.transactionIds.length} paycheck(s)`,
    });
    res.status(201).json({ runId, checkIds: made.checkIds, bankAccountId: String(bank.id), count: made.transactionIds.length, warnings });
  } catch (err) { fail(res, err, "run"); }
});

/** Paychecks for a year, each with its running totals, ready for a pay stub. */
router.get("/paychecks", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const year = Number(req.query.year) || new Date().getFullYear();
    if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new PayError("Choose a year.");
    const [rows, staff, [company]] = await Promise.all([
      filed(companyId, year), employees(companyId),
      db.select().from(companies).where(eq(companies.id, companyId)),
    ]);
    const running = new Map<string, Record<string, number>>();
    const out = rows.map((row) => {
      const total = { ...(running.get(row.employeeId) ?? {}) };
      if (!row.void) {
        for (const [key, value] of Object.entries(row.amounts)) total[key] = (total[key] ?? 0) + (value as number);
        running.set(row.employeeId, total);
      }
      const employee = staff.find((e) => e.id === row.employeeId);
      return {
        ...row,
        address: employee?.profile.address ?? "",
        ssnOnFile: maskStoredTaxId(employee?.ssn),
        amounts: inDollars(row.amounts),
        yearToDate: inDollars(total as unknown as PaycheckAmounts),
      };
    });
    res.json({ companyName: company?.name ?? "", paychecks: out.reverse() });
  } catch (err) { fail(res, err, "paychecks"); }
});

router.post("/void", async (req, res) => {
  try {
    const user = userOf(req);
    const { companyId } = user;
    const ids = Array.isArray(req.body?.paycheckIds) ? req.body.paycheckIds.map(String).slice(0, 200) : [];
    const { rows } = await pool.query(
      `SELECT transaction_id AS "transactionId", employee_name AS name, to_char(pay_date, 'YYYY-MM-DD') AS "payDate"
         FROM payroll_checks WHERE company_id = $1 AND id = ANY($2::text[])`,
      [companyId, ids],
    );
    if (!rows.length) return void res.status(404).json({ error: "No paychecks were chosen." });

    // All are checked before any is voided.
    for (const day of new Set(rows.map((r) => r.payDate as string))) {
      const locked = await filedQuarterMessage(companyId, day);
      if (locked) throw new CheckError(locked, 409, "FILED");
    }
    const closedUntil = await getClosedUntil(companyId);
    const open: { id: string; bankAccountId: string | null }[] = [];
    for (const row of rows) {
      const [tx] = await db.select().from(transactions)
        .where(and(eq(transactions.id, row.transactionId), eq(transactions.companyId, companyId)));
      if (!tx || tx.isVoid) continue;
      if (tx.status === "CLEARED" || tx.status === "RECONCILED") {
        throw new CheckError(`The register shows the bank has paid ${row.name}'s paycheck, so it can't be voided.`, 409);
      }
      if (isInClosedPeriod(tx.date, closedUntil)) {
        throw new CheckError(`This period is locked through ${closedUntilLabel(closedUntil)}.`, 403, "PERIOD_LOCKED");
      }
      open.push({ id: String(tx.id), bankAccountId: tx.bankAccountId });
    }
    for (const tx of open) {
      await db.update(transactions).set({ isVoid: true, status: "VOID", updatedAt: new Date() })
        .where(and(eq(transactions.id, tx.id), eq(transactions.companyId, companyId)));
      await voidGlEntries(tx.id, companyId);
      if (await writtenCheckFor(companyId, tx.id)) await releaseCheck(companyId, tx.id, user.id);
      logAudit({
        req, companyId, userId: user.id, userEmail: user.email, userName: user.name, action: "VOID",
        entityType: "TRANSACTION", entityId: tx.id, description: "Voided a paycheck",
      });
    }
    for (const bankId of new Set(open.map((t) => t.bankAccountId))) await recomputeBankBalance(bankId, companyId);
    res.json({ voided: open.length });
  } catch (err) { fail(res, err, "void"); }
});

export default router;
