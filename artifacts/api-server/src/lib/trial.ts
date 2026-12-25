/** The free trial starts when the organization signs up. No card is asked for. */
export const TRIAL_DAYS = 14;

// Stripe Checkout will not accept a trial that ends sooner than 48 hours from now.
const CHECKOUT_MINIMUM_MS = 48 * 60 * 60 * 1000 + 10 * 60 * 1000;

export function appTrialEnd(createdAt: Date): Date {
  const end = new Date(createdAt);
  end.setDate(end.getDate() + TRIAL_DAYS);
  return end;
}

/**
 * When someone subscribing now should first be charged, or null to charge them now. Subscribing
 * during the trial must never cut it short. In its last two days Stripe's minimum gives them a
 * little longer rather than charging early.
 */
export function firstChargeDate(
  company: { subscriptionStatus: string | null; createdAt: Date },
  now: Date = new Date(),
): Date | null {
  if (company.subscriptionStatus !== "TRIAL") return null;
  const end = appTrialEnd(company.createdAt);
  if (end.getTime() <= now.getTime()) return null;
  return new Date(Math.max(end.getTime(), now.getTime() + CHECKOUT_MINIMUM_MS));
}
