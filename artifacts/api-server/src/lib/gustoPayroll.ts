/**
 * Turns a Gusto payroll into the amounts of a journal entry.
 *
 * Debits are what the payroll cost: wages, the employer's taxes and benefit contributions, and
 * reimbursements. Credits are what has to be paid out: net pay, taxes, and amounts withheld. Money
 * is handled in cents, and a payroll whose parts don't add up to Gusto's own totals is refused.
 */

export interface WagePart {
  employeeId: string;
  employeeName: string;
  earning: string;
  cents: number;
}

export interface PayrollAmounts {
  wages: WagePart[];
  employerTaxes: number;
  employerBenefits: number;
  reimbursements: number;
  /** Net pay plus reimbursements: what reaches employees. */
  netPay: number;
  taxes: number;
  deductions: number;
}

export class PayrollMismatch extends Error {}

export const cents = (value: unknown): number => {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) throw new PayrollMismatch("Gusto sent an amount that isn't a number.");
  return Math.round(n * 100);
};

const sum = <T>(rows: T[] | undefined, amount: (row: T) => unknown) => (rows ?? []).reduce((s, r) => s + cents(amount(r)), 0);

const dollars = (c: number) => (c / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });

export function payrollAmounts(payroll: any): PayrollAmounts {
  const totals = payroll?.totals;
  if (!totals) throw new PayrollMismatch("Gusto hasn't calculated totals for this payroll.");
  const wages: WagePart[] = [];
  let gross = 0;
  let net = 0;
  let employeeTaxes = 0;
  let reimbursements = 0;
  let deductions = 0;

  for (const person of payroll.employee_compensations ?? []) {
    if (person.excluded) continue;
    const employeeId = String(person.employee_uuid);
    const employeeName = [person.first_name, person.last_name].filter(Boolean).join(" ") || "Employee";
    const personGross = cents(person.gross_pay);
    const personNet = cents(person.net_pay);
    const personTaxes = sum((person.taxes ?? []).filter((t: any) => !t.employer), (t: any) => t.amount);
    const fixed: any[] = person.fixed_compensations ?? [];
    // Cash tips go straight to the employee, so they are neither an expense nor owed.
    const cashTips = sum(fixed.filter((f) => /^cash tips$/i.test(f.name)), (f) => f.amount);
    const listed = sum(person.reimbursements, (r: any) => r.amount);
    const asEarning = sum(fixed.filter((f) => /^reimbursement$/i.test(f.name)), (f) => f.amount);
    reimbursements += listed || asEarning;

    const earnings = new Map<string, number>();
    for (const part of [...fixed, ...(person.hourly_compensations ?? [])]) {
      const name = String(part.name ?? "").trim() || "Wages";
      if (/^(cash tips|reimbursement)$/i.test(name)) continue;
      const amount = cents(part.amount);
      if (amount) earnings.set(name, (earnings.get(name) ?? 0) + amount);
    }
    // Paid time off and overtime adjustments are in gross pay but not in those two lists.
    const other = personGross - cashTips - [...earnings.values()].reduce((s, c) => s + c, 0);
    if (other < 0) throw new PayrollMismatch(`${employeeName}'s earnings come to more than their gross pay.`);
    if (other > 0) earnings.set("Other pay", (earnings.get("Other pay") ?? 0) + other);
    for (const [earning, amount] of earnings) wages.push({ employeeId, employeeName, earning, cents: amount });

    const withheld = personGross - cashTips - personNet - personTaxes;
    if (withheld < 0) throw new PayrollMismatch(`${employeeName}'s net pay and taxes come to more than their gross pay.`);
    deductions += withheld;
    gross += personGross;
    net += personNet;
    employeeTaxes += personTaxes;
  }

  const expect = (label: string, ours: number, theirs: unknown) => {
    if (ours !== cents(theirs)) {
      throw new PayrollMismatch(`${label} add up to ${dollars(ours)} by employee, but Gusto's total is ${dollars(cents(theirs))}.`);
    }
  };
  expect("Gross pay amounts", gross, totals.gross_pay);
  expect("Net pay amounts", net, totals.net_pay);
  expect("Employee taxes", employeeTaxes, totals.employee_taxes);
  expect("Reimbursements", reimbursements, totals.reimbursements);

  const employerTaxes = cents(totals.employer_taxes);
  const employerBenefits = cents(totals.benefits);
  return {
    wages,
    employerTaxes,
    employerBenefits,
    reimbursements,
    netPay: net + reimbursements,
    taxes: employeeTaxes + employerTaxes,
    deductions: deductions + employerBenefits,
  };
}

/** The parts of the entry, each of which needs an account. */
export const LINES = [
  { key: "wages", label: "Wages", side: "debit", of: (a: PayrollAmounts) => a.wages.reduce((s, w) => s + w.cents, 0) },
  { key: "employer_taxes", label: "Employer payroll taxes", side: "debit", of: (a: PayrollAmounts) => a.employerTaxes },
  { key: "employer_benefits", label: "Employer benefit contributions", side: "debit", of: (a: PayrollAmounts) => a.employerBenefits },
  { key: "reimbursements", label: "Reimbursements", side: "debit", of: (a: PayrollAmounts) => a.reimbursements },
  { key: "net_pay", label: "Net pay to employees", side: "credit", of: (a: PayrollAmounts) => a.netPay },
  { key: "taxes_payable", label: "Payroll taxes to be paid", side: "credit", of: (a: PayrollAmounts) => a.taxes },
  { key: "deductions_payable", label: "Withholdings and contributions to be paid", side: "credit", of: (a: PayrollAmounts) => a.deductions },
] as const;

export type AccountMap = Map<string, string>;

/** A pay type's own account wins, then a person's, then the one for wages. */
export const wageAccount = (map: AccountMap, part: WagePart): string | undefined =>
  map.get(`earning:${part.earning}`) ?? map.get(`employee:${part.employeeId}`) ?? map.get("wages");

export interface EntryLine {
  accountId: string;
  debit: number;
  credit: number;
  description: string;
}

/** The entry by account, or the labels of the parts still needing one. No names go into it. */
export function entryLines(amounts: PayrollAmounts, map: AccountMap): { lines: EntryLine[]; missing: string[] } {
  const totals = new Map<string, EntryLine>();
  const missing = new Set<string>();
  const add = (accountId: string | undefined, side: "debit" | "credit", amount: number, label: string) => {
    if (!amount) return;
    if (!accountId) return void missing.add(label);
    const key = `${side}:${accountId}:${label}`;
    const line = totals.get(key) ?? { accountId, debit: 0, credit: 0, description: `Payroll: ${label.toLowerCase()}` };
    line[side] += amount;
    totals.set(key, line);
  };
  for (const part of amounts.wages) add(wageAccount(map, part), "debit", part.cents, "Wages");
  for (const line of LINES) if (line.key !== "wages") add(map.get(line.key), line.side, line.of(amounts), line.label);
  return {
    lines: [...totals.values()].map((l) => ({ ...l, debit: l.debit / 100, credit: l.credit / 100 })),
    missing: [...missing],
  };
}
