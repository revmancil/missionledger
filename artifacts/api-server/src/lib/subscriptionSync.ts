import { pool } from "@workspace/db";
import { getUncachableStripeClient } from "./stripeClient";

/**
 * Keeps companies.subscription_status in step with Stripe by asking Stripe directly, so
 * access never depends on a webhook having been delivered.
 */

// past_due stays paid-up: Stripe is still retrying the card, and moves the subscription to
// unpaid or canceled itself if the retries fail.
const PAYING = new Set(["active", "trialing", "past_due"]);

const RECHECK_UNPAID_MS = 10_000;
const RECHECK_ACTIVE_MS = 60 * 60 * 1000;

const lastChecked = new Map<string, number>();
const inFlight = new Map<string, Promise<SubscriptionCheck>>();

export interface SubscriptionCheck {
  /** subscription_status after the check (unchanged if Stripe could not be reached). */
  status: string | null;
  /** True only when Stripe confirmed a paying subscription during this check. */
  payingInStripe: boolean;
}

async function check(companyId: string): Promise<SubscriptionCheck> {
  const { rows } = await pool.query(
    `SELECT subscription_status, stripe_customer_id, stripe_subscription_id, is_comped
       FROM companies WHERE id = $1 LIMIT 1`,
    [companyId],
  );
  const company = rows[0];
  if (!company) return { status: null, payingInStripe: false };
  const status = company.subscription_status as string;
  if (!company.stripe_customer_id || company.is_comped) return { status, payingInStripe: false };

  let paying: { id: string } | undefined;
  try {
    const stripe = await getUncachableStripeClient();
    const list = await stripe.subscriptions.list(
      { customer: company.stripe_customer_id, status: "all", limit: 20 },
      { timeout: 6_000, maxNetworkRetries: 0 },
    );
    paying = list.data.find((s) => PAYING.has(s.status));
  } catch (err) {
    console.error(`[subscription] Could not check Stripe for company ${companyId}:`, (err as Error).message);
    return { status, payingInStripe: false };
  }

  if (paying) {
    if (status !== "ACTIVE" || company.stripe_subscription_id !== paying.id) {
      await pool.query(
        `UPDATE companies
            SET subscription_status = 'ACTIVE', stripe_subscription_id = $2, updated_at = NOW()
          WHERE id = $1`,
        [companyId, paying.id],
      );
      console.log(`[subscription] Company ${companyId} is paying (${paying.id}); marked ACTIVE.`);
    }
    return { status: "ACTIVE", payingInStripe: true };
  }

  // Only take access away from an organization that got it from a Stripe subscription in the
  // first place. One that was made ACTIVE by hand is left alone.
  if (status === "ACTIVE" && company.stripe_subscription_id) {
    const res = await pool.query(
      `UPDATE companies SET subscription_status = 'CANCELLED', updated_at = NOW()
        WHERE id = $1 AND is_comped = false AND stripe_subscription_id = $2`,
      [companyId, company.stripe_subscription_id],
    );
    if (res.rowCount) {
      console.log(`[subscription] Company ${companyId} no longer has a paying subscription; marked CANCELLED.`);
      return { status: "CANCELLED", payingInStripe: false };
    }
  }
  return { status, payingInStripe: false };
}

/** Checks Stripe now. Concurrent callers for the same company share one request. */
export function checkSubscriptionNow(companyId: string): Promise<SubscriptionCheck> {
  const running = inFlight.get(companyId);
  if (running) return running;
  lastChecked.set(companyId, Date.now());
  const p = check(companyId)
    .catch((err) => {
      console.error(`[subscription] Check failed for company ${companyId}:`, err);
      return { status: null, payingInStripe: false };
    })
    .finally(() => inFlight.delete(companyId));
  inFlight.set(companyId, p);
  return p;
}

/**
 * Checks Stripe if it has been long enough since the last look: seconds for an organization
 * that appears unpaid (they may have just paid), an hour for one that is active.
 * Returns null when no check was due.
 */
export function checkSubscriptionIfDue(companyId: string, currentStatus: string): Promise<SubscriptionCheck> | null {
  const running = inFlight.get(companyId);
  if (running) return running;
  const interval = currentStatus === "ACTIVE" ? RECHECK_ACTIVE_MS : RECHECK_UNPAID_MS;
  if (Date.now() - (lastChecked.get(companyId) ?? 0) < interval) return null;
  return checkSubscriptionNow(companyId);
}
