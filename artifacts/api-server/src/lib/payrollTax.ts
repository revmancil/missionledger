/**
 * Federal paycheck math. Money is in whole cents.
 *
 * Income tax follows Publication 15-T, Worksheet 1A (percentage method for automated payroll).
 * Ministers are not subject to Social Security or Medicare withholding (they pay it themselves),
 * their housing allowance is left out of taxable wages, and income tax is withheld only if wanted.
 * A church that elected out on Form 8274 withholds and pays none either, for anyone.
 *
 * A year with no figures here can't be paid. Add each new year from Publications 15 and 15-T.
 */

export type FilingStatus = "SINGLE" | "MARRIED" | "HOH";
export type PayFrequency = "WEEKLY" | "BIWEEKLY" | "SEMIMONTHLY" | "MONTHLY";

export const PERIODS: Record<PayFrequency, number> = { WEEKLY: 52, BIWEEKLY: 26, SEMIMONTHLY: 24, MONTHLY: 12 };

/** [wages at least (dollars), tax on that amount (dollars), percent on the excess] */
export type Bracket = readonly [number, number, number];
type Tables = Record<FilingStatus, readonly Bracket[]>;

interface YearFigures {
  socialSecurityWageBase: number;
  /** Worksheet 1A line 1g: left out when the Step 2 box is not checked. */
  line1g: { married: number; other: number };
  /** Line 1k: for each allowance on a W-4 from 2019 or earlier. */
  allowance: number;
  standard: Tables;
  stepTwo: Tables;
}

export const TAX_YEARS: Record<number, YearFigures> = {
  2027: {
    socialSecurityWageBase: 192_300,
    line1g: { married: 12_900, other: 8_600 },
    allowance: 4_300,
    standard: {
      MARRIED: [[0, 0, 0], [20300, 0, 10], [45900, 2560, 12], [124350, 11974, 22], [238550, 37098, 24], [436950, 84714, 32], [549400, 120698, 35], [813950, 213290.5, 37]],
      SINGLE: [[0, 0, 0], [8000, 0, 10], [20800, 1280, 12], [60025, 5987, 22], [117125, 18549, 24], [216325, 42357, 32], [272550, 60349, 35], [669375, 199237.75, 37]],
      HOH: [[0, 0, 0], [16325, 0, 10], [34575, 1825, 12], [85975, 7993, 22], [125425, 16672, 24], [224625, 40480, 32], [280875, 58480, 35], [677675, 197360, 37]],
    },
    stepTwo: {
      MARRIED: [[0, 0, 0], [16600, 0, 10], [29400, 1280, 12], [68625, 5987, 22], [125725, 18549, 24], [224925, 42357, 32], [281150, 60349, 35], [413425, 106645.25, 37]],
      SINGLE: [[0, 0, 0], [8300, 0, 10], [14700, 640, 12], [34313, 2993.5, 22], [62863, 9274.5, 24], [112463, 21178.5, 32], [140575, 30174.5, 35], [338988, 99618.88, 37]],
      HOH: [[0, 0, 0], [12463, 0, 10], [21588, 912.5, 12], [47288, 3996.5, 22], [67013, 8336, 24], [116613, 20240, 32], [144738, 29240, 35], [343138, 98680, 37]],
    },
  },
};

const ADDITIONAL_MEDICARE_OVER = 200_000_00;

export interface PayProfile {
  workerType: "STAFF" | "MINISTER";
  payType: "SALARY" | "HOURLY";
  /** Per pay period for salary, per hour for hourly. */
  payRate: number;
  payFrequency: PayFrequency;
  /** Ministers only, per pay period. */
  housingAllowance: number;
  /** NEW is 2020 or later, OLD is 2019 or earlier, NONE is treated as single with no entries. */
  w4Version: "NEW" | "OLD" | "NONE";
  filingStatus: FilingStatus;
  multipleJobs: boolean;
  /** W-4 steps 3, 4(a) and 4(b), for a year. */
  dependentsCredit: number;
  otherIncome: number;
  deductions: number;
  /** Withheld each pay on top of the calculation. */
  extraWithholding: number;
  allowances: number;
  exempt: boolean;
  /** Ministers only: whether to calculate income tax from the W-4. */
  withholdIncomeTax: boolean;
  /** Per pay period. 403(b) lowers income-taxable wages; a Section 125 health plan lowers all. */
  retirement: number;
  health: number;
  otherDeduction: number;
}

export interface PayInput {
  hours: number;
  overtimeHours: number;
  extraPay: number;
  reimbursement: number;
}

/** Already paid this calendar year, for the limits that run across a year. */
export interface YearToDate {
  socialSecurityWages: number;
  medicareWages: number;
}

export interface PaycheckAmounts {
  base: number;
  overtime: number;
  extra: number;
  gross: number;
  housing: number;
  reimbursement: number;
  /** Form W-2 box 1 and Form 941 line 2. */
  incomeTaxWages: number;
  federalTax: number;
  socialSecurityWages: number;
  socialSecurity: number;
  medicareWages: number;
  medicare: number;
  additionalMedicareWages: number;
  additionalMedicare: number;
  employerSocialSecurity: number;
  employerMedicare: number;
  retirement: number;
  health: number;
  otherDeduction: number;
  net: number;
}

export class PayError extends Error {}

export function figuresFor(year: number): YearFigures {
  const figures = TAX_YEARS[year];
  if (!figures) {
    throw new PayError(`MissionLedger doesn't have the ${year} tax figures, so it can't run a payday dated in ${year}.`);
  }
  return figures;
}

export function incomeTaxWithholding(year: number, taxable: number, profile: PayProfile): number {
  const figures = figuresFor(year);
  if (profile.exempt) return 0;
  if (profile.workerType === "MINISTER" && !profile.withholdIncomeTax) return profile.extraWithholding;
  const periods = PERIODS[profile.payFrequency];
  const version = profile.w4Version;
  const current = version === "NEW";
  // An old W-4 knows only single and married; no W-4 at all is single.
  const status: FilingStatus = version === "NONE" || (version === "OLD" && profile.filingStatus === "HOH") ? "SINGLE" : profile.filingStatus;
  const stepTwo = current && profile.multipleJobs;

  let annual = taxable * periods;
  if (version === "OLD") {
    annual -= profile.allowances * figures.allowance * 100;
  } else {
    const line1g = stepTwo ? 0 : (status === "MARRIED" ? figures.line1g.married : figures.line1g.other) * 100;
    annual += (current ? profile.otherIncome : 0) - (current ? profile.deductions : 0) - line1g;
  }
  annual = Math.max(0, annual);

  const table = (stepTwo ? figures.stepTwo : figures.standard)[status];
  let row = table[0]!;
  for (const candidate of table) if (annual >= candidate[0] * 100) row = candidate;
  const tentative = (row[1] * 100 + ((annual - row[0] * 100) * row[2]) / 100) / periods;
  const credit = current ? profile.dependentsCredit / periods : 0;
  const extra = version === "NONE" ? 0 : profile.extraWithholding;
  return Math.round(Math.max(0, tentative - credit)) + extra;
}

export function paycheck(
  year: number,
  profile: PayProfile,
  input: PayInput,
  toDate: YearToDate,
  elected8274: boolean,
): PaycheckAmounts {
  const figures = figuresFor(year);
  const hourly = profile.payType === "HOURLY";
  const base = hourly ? Math.round(input.hours * profile.payRate) : profile.payRate;
  const overtime = hourly ? Math.round(input.overtimeHours * profile.payRate * 1.5) : 0;
  const extra = input.extraPay;
  const gross = base + overtime + extra;
  const minister = profile.workerType === "MINISTER";
  const housing = minister ? profile.housingAllowance : 0;
  const { retirement, health, otherDeduction } = profile;

  const incomeTaxWages = gross - retirement - health;
  if (incomeTaxWages < 0) throw new PayError("The 403(b) and health deductions come to more than the pay.");
  const federalTax = incomeTaxWithholding(year, incomeTaxWages, profile);

  const fica = !minister && !elected8274;
  const wages = fica ? Math.max(0, gross - health) : 0;
  const room = Math.max(0, figures.socialSecurityWageBase * 100 - toDate.socialSecurityWages);
  const socialSecurityWages = Math.min(wages, room);
  const socialSecurity = Math.round((socialSecurityWages * 62) / 1000);
  const additionalMedicareWages = Math.max(0, Math.min(wages, toDate.medicareWages + wages - ADDITIONAL_MEDICARE_OVER));
  const additionalMedicare = Math.round((additionalMedicareWages * 9) / 1000);
  const employerMedicare = Math.round((wages * 145) / 10000);
  const medicare = employerMedicare + additionalMedicare;

  const net = gross + housing + input.reimbursement - federalTax - socialSecurity - medicare - retirement - health - otherDeduction;
  if (net <= 0) throw new PayError("Taxes and deductions leave nothing to pay.");

  return {
    base, overtime, extra, gross, housing,
    reimbursement: input.reimbursement,
    incomeTaxWages, federalTax,
    socialSecurityWages, socialSecurity,
    medicareWages: wages, medicare,
    additionalMedicareWages, additionalMedicare,
    employerSocialSecurity: socialSecurity,
    employerMedicare,
    retirement, health, otherDeduction, net,
  };
}
