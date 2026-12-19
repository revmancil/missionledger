/**
 * The official MissionLedger price list. Marketing pages, the billing page, checkout,
 * subscription emails and the Stripe provisioning script all read from here.
 *
 * Amounts are whole US cents. Changing one does not change anything in Stripe: run the
 * provisioning script, which creates new prices and never edits or archives old ones.
 */

export type PlanKey = "starter" | "professional" | "enterprise";
export type BillingInterval = "month" | "year";

export const PLAN_KEYS: readonly PlanKey[] = ["starter", "professional", "enterprise"];
export const INTERVALS: readonly BillingInterval[] = ["month", "year"];
export const CURRENCY = "usd";
export const TRIAL_DAYS = 14;

export interface PlanDefinition {
  key: PlanKey;
  /** Must equal the Stripe product name: entitlements are decided by it. */
  name: string;
  blurb: string;
  popular: boolean;
  /** Only list things the application actually does. */
  features: string[];
  standard: Record<BillingInterval, number>;
  founding: Record<BillingInterval, number>;
}

export const PLANS: Record<PlanKey, PlanDefinition> = {
  starter: {
    key: "starter",
    name: "Starter",
    blurb: "For small organizations getting off spreadsheets.",
    popular: false,
    features: [
      "1 bank account",
      "Up to 500 transactions / month",
      "Fund accounting & standard reports",
      "Donor & giver records",
      "Giving statements",
      "Opening balances wizard",
      "Email support",
    ],
    standard: { month: 2900, year: 29000 },
    founding: { month: 1900, year: 19000 },
  },
  professional: {
    key: "professional",
    name: "Professional",
    blurb: "For growing nonprofits and churches with real fund activity.",
    popular: true,
    features: [
      "5 bank accounts",
      "Unlimited transactions",
      "Advanced reports & analytics",
      "Bank reconciliation",
      "Period close tool",
      "990 reporting tool",
      "Pledges & campaigns",
      "Multi-user access",
      "Priority support",
    ],
    standard: { month: 6900, year: 69000 },
    founding: { month: 4900, year: 49000 },
  },
  enterprise: {
    key: "enterprise",
    name: "Enterprise",
    blurb: "For associations and multi-entity organizations.",
    popular: false,
    features: [
      "Everything in Professional",
      "Unlimited bank accounts & users",
      "Custom reports",
      "Multi-organization access",
      "W-9 storage & 1099 list",
      "Dedicated onboarding",
      "Dedicated support",
    ],
    standard: { month: 14900, year: 149000 },
    founding: { month: 9900, year: 99000 },
  },
};

/** Sold by conversation, not by checkout, and never part of the founding discount. */
export const CUSTOM_PLAN = {
  key: "custom" as const,
  name: "Custom",
  blurb: "For organizations that need MissionLedger shaped around how they work.",
  features: [
    "Everything in Enterprise",
    "Features tailored to your organization",
    "Guided setup for your workflows",
    "Dedicated support",
  ],
};

export const FOUNDING = {
  campaignId: "founding50",
  name: "Founding 50 Program",
  path: "/founding50",
  capacity: 50,
  introMonths: 12,
  /** How long a spot is held while someone is on the Stripe payment page. Stripe's minimum is 30. */
  reservationMinutes: 31,
} as const;

export const FOUNDING_TERMS: readonly string[] = [
  "Available to the first 50 eligible organizations that complete a first paid subscription, across all plans combined.",
  "One founding membership per organization. Free trials, unfinished checkouts, failed payments and complimentary accounts do not count.",
  "Founding pricing lasts for the first 12 months of paid service. Annual subscribers receive it for their first annual billing period.",
  "After the introductory period your subscription renews at the standard price shown for your plan, until you cancel.",
  "Canceling and subscribing again does not restart or extend the founding discount.",
  "Changing plan or billing interval during the introductory period is handled by our support team.",
  "Custom plans are negotiated separately. The discount cannot be combined with other offers.",
];

export const isPlanKey = (v: unknown): v is PlanKey => typeof v === "string" && (PLAN_KEYS as readonly string[]).includes(v);
export const isInterval = (v: unknown): v is BillingInterval => v === "month" || v === "year";

export function planByName(name: string): PlanDefinition | null {
  const wanted = name.trim().toLowerCase();
  return PLAN_KEYS.map((k) => PLANS[k]).find((p) => p.name.toLowerCase() === wanted) ?? null;
}

/** How the app finds its Stripe price, independent of Stripe's generated ids. */
export const lookupKey = (plan: PlanKey, interval: BillingInterval) => `ml_${plan}_${interval}_2026`;
export const couponId = (plan: PlanKey, interval: BillingInterval) => `ml_founding50_${plan}_${interval}`;

/** Amount taken off each discounted invoice. */
export const discountCents = (plan: PlanKey, interval: BillingInterval) =>
  PLANS[plan].standard[interval] - PLANS[plan].founding[interval];

/** Saved over the whole introductory period: twelve monthly invoices, or one annual one. */
export const firstYearSavingsCents = (plan: PlanKey, interval: BillingInterval) =>
  discountCents(plan, interval) * (interval === "month" ? FOUNDING.introMonths : 1);

export function formatUsd(cents: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
  }).format(cents / 100);
}

/** Shown before purchase, on Stripe's payment page and in the enrollment email. */
export function introDisclosure(plan: PlanKey, interval: BillingInterval): string {
  const p = PLANS[plan];
  return interval === "month"
    ? `${formatUsd(p.founding.month)} a month for your first ${FOUNDING.introMonths} months, then ${formatUsd(p.standard.month)} a month until you cancel.`
    : `${formatUsd(p.founding.year)} for your first year, then ${formatUsd(p.standard.year)} a year until you cancel.`;
}
