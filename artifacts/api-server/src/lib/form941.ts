/**
 * Federal payroll tax deposit dates and the Form 941 figures. Money is in cents, days are
 * "YYYY-MM-DD" and a period is a month, "YYYY-MM".
 *
 * Sources: IRS Publication 15 (2027), section 11 (monthly schedule, legal holidays, $100,000 and
 * $2,500 rules); Instructions for Form 941 (lines and due dates); Publication 15-A (2027),
 * section 4 (ministers: salary on line 2, no Social Security or Medicare wages).
 */

/** Legal holidays in the District of Columbia, the ones that move a federal tax date. */
const HOLIDAYS = new Set([
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-04-16", "2027-05-31", "2027-06-18", "2027-07-05",
  "2027-09-06", "2027-10-11", "2027-11-11", "2027-11-25", "2027-12-24", "2027-12-31",
  // Early 2028, for what 2027 pay comes due.
  "2028-01-17", "2028-02-21",
]);

const toDate = (day: string) => new Date(`${day}T12:00:00Z`);
const toDay = (date: Date) => date.toISOString().slice(0, 10);

/** The day itself, or the next one that isn't a weekend or holiday. */
export function nextBusinessDay(day: string): string {
  const date = toDate(day);
  while (date.getUTCDay() === 0 || date.getUTCDay() === 6 || HOLIDAYS.has(toDay(date))) {
    date.setUTCDate(date.getUTCDate() + 1);
  }
  return toDay(date);
}

/** `month` counts from 1 and may run past 12. */
const dayOf = (year: number, month: number, day: number) => toDay(new Date(Date.UTC(year, month - 1, day, 12)));

/** A monthly depositor pays a month's taxes by the 15th of the next month. */
export function depositDueDate(period: string): string {
  const [year, month] = period.split("-").map(Number) as [number, number];
  return nextBusinessDay(dayOf(year, month + 1, 15));
}

export const quarterOf = (day: string) => Math.ceil(Number(day.slice(5, 7)) / 3);

export const quarterPeriods = (year: number, quarter: number) =>
  [1, 2, 3].map((n) => `${year}-${String((quarter - 1) * 3 + n).padStart(2, "0")}`);

/** Due the last day of the month after the quarter; ten days more if every deposit was on time. */
export function returnDueDates(year: number, quarter: number): { due: string; extended: string } {
  const after = quarter * 3 + 1;
  return {
    due: nextBusinessDay(dayOf(year, after + 1, 0)),
    extended: nextBusinessDay(dayOf(year, after + 1, 10)),
  };
}

export interface PaycheckTax {
  incomeTaxWages: number;
  federalTax: number;
  socialSecurityWages: number;
  socialSecurity: number;
  medicareWages: number;
  medicare: number;
  additionalMedicareWages: number;
  employerSocialSecurity: number;
  employerMedicare: number;
}

/** What one paycheck adds to the deposit: withheld from the person plus the employer's share. */
export const taxOwed = (a: PaycheckTax) =>
  a.federalTax + a.socialSecurity + a.medicare + a.employerSocialSecurity + a.employerMedicare;

/** A month's totals for pay made outside MissionLedger. */
export interface OutsidePay {
  /** People paid for the pay period including the 12th who aren't paid through MissionLedger. */
  employees: number;
  wages: number;
  federalTax: number;
  socialSecurityWages: number;
  medicareWages: number;
  additionalMedicareWages: number;
  /** Already sent to the IRS for this month, and not recorded as a deposit here. */
  deposited: number;
}

const socialSecurityTax = (wages: number) => Math.round((wages * 124) / 1000);
const medicareTax = (wages: number) => Math.round((wages * 29) / 1000);
const additionalTax = (wages: number) => Math.round((wages * 9) / 1000);

export const outsideTax = (o: OutsidePay) =>
  o.federalTax + socialSecurityTax(o.socialSecurityWages) + medicareTax(o.medicareWages) + additionalTax(o.additionalMedicareWages);

export interface FiledPay {
  employeeId: string;
  payDate: string;
  periodStart: string;
  periodEnd: string;
  amounts: PaycheckTax;
}

/** The figures in Part 1 and Part 2, named for their line numbers. */
export interface Return941 {
  line1: number;
  line2: number;
  line3: number;
  line4: boolean;
  line5aWages: number;
  line5a: number;
  line5cWages: number;
  line5c: number;
  line5dWages: number;
  line5d: number;
  line5e: number;
  line6: number;
  line7: number;
  line10: number;
  line12: number;
  line13: number;
  line14: number;
  line15: number;
  /** Tax owed for each month of the quarter; adds up to line 12. */
  months: [number, number, number];
}

export function quarterReturn(input: {
  year: number;
  quarter: number;
  paychecks: FiledPay[];
  outside: ReadonlyMap<string, OutsidePay>;
  deposits: { period: string; amount: number }[];
}): Return941 {
  const periods = quarterPeriods(input.year, input.quarter);
  const paid = input.paychecks.filter((p) => periods.includes(p.payDate.slice(0, 7)));
  const outside = periods.map((p) => input.outside.get(p));
  const fromOutside = (pick: (o: OutsidePay) => number) => outside.reduce((s, o) => s + (o ? pick(o) : 0), 0);
  const total = (pick: (a: PaycheckTax) => number, other: (o: OutsidePay) => number) =>
    paid.reduce((s, p) => s + pick(p.amounts), fromOutside(other));

  // Line 1 counts who was on the payroll for the period including the 12th of the last month.
  const twelfth = `${periods[2]}-12`;
  const counted = new Set(
    input.paychecks.filter((p) => p.periodStart <= twelfth && p.periodEnd >= twelfth).map((p) => p.employeeId),
  );
  const line1 = counted.size + (outside[2]?.employees ?? 0);

  const line2 = total((a) => a.incomeTaxWages, (o) => o.wages);
  const line3 = total((a) => a.federalTax, (o) => o.federalTax);
  const line5aWages = total((a) => a.socialSecurityWages, (o) => o.socialSecurityWages);
  const line5cWages = total((a) => a.medicareWages, (o) => o.medicareWages);
  const line5dWages = total((a) => a.additionalMedicareWages, (o) => o.additionalMedicareWages);
  const line5a = socialSecurityTax(line5aWages);
  const line5c = medicareTax(line5cWages);
  const line5d = additionalTax(line5dWages);
  const line5e = line5a + line5c + line5d;
  const line6 = line3 + line5e;

  const months = periods.map((period) => {
    const other = input.outside.get(period);
    return paid
      .filter((p) => p.payDate.startsWith(period))
      .reduce((s, p) => s + taxOwed(p.amounts), other ? outsideTax(other) : 0);
  }) as [number, number, number];
  const line12 = months[0] + months[1] + months[2];
  // Rounding each paycheck's tax separately differs from the rate times the quarter's wages.
  // Outside pay is entered as quarter figures by month, so its rounding lands here too.
  const line7 = line12 - line6;
  const line13 = input.deposits
    .filter((d) => periods.includes(d.period))
    .reduce((s, d) => s + d.amount, fromOutside((o) => o.deposited));

  return {
    line1, line2, line3,
    line4: line2 > 0 && line5aWages === 0 && line5cWages === 0,
    line5aWages, line5a, line5cWages, line5c, line5dWages, line5d, line5e,
    line6, line7,
    line10: line12,
    line12,
    line13,
    line14: Math.max(0, line12 - line13),
    line15: Math.max(0, line13 - line12),
    months,
  };
}

export type DepositStatus = "NONE" | "PAID" | "DUE" | "OVERDUE";

export function depositStatus(owed: number, paid: number, dueDate: string, today: string): DepositStatus {
  if (owed <= 0 && paid <= 0) return "NONE";
  if (paid >= owed) return "PAID";
  return today > dueDate ? "OVERDUE" : "DUE";
}
