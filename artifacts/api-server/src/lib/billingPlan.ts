import type Stripe from "stripe";

/** The plan and billing interval an organization is paying for right now. */
export interface CurrentPlan {
  subscriptionId: string;
  /** The subscription line a plan change replaces. */
  itemId: string;
  priceId: string;
  /** Matches the plan ids returned by /api/stripe/plans. */
  productId: string;
  interval: "month" | "year";
  /** When the current billing period ends (the next charge, unless it cancels). ISO 8601. */
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  /** Set while the subscription is in its free trial: when the first charge happens. ISO 8601. */
  trialEndsAt: string | null;
}

// past_due stays: Stripe is still retrying the card, so they are still on the plan.
const PAYING = new Set(["active", "trialing", "past_due"]);

/** Picks the paying subscription out of a customer's subscriptions. Null when there isn't a usable one. */
export function describeSubscription(subscriptions: readonly Stripe.Subscription[]): CurrentPlan | null {
  const sub = subscriptions.find((s) => PAYING.has(s.status));
  const item = sub?.items.data[0];
  const interval = item?.price.recurring?.interval;
  if (!sub || !item || (interval !== "month" && interval !== "year")) return null;

  const product = item.price.product;
  const periodEnd = (item as { current_period_end?: number }).current_period_end ?? sub.current_period_end;
  return {
    subscriptionId: sub.id,
    itemId: item.id,
    priceId: item.price.id,
    productId: typeof product === "string" ? product : product.id,
    interval,
    currentPeriodEnd: typeof periodEnd === "number" ? new Date(periodEnd * 1000).toISOString() : null,
    cancelAtPeriodEnd: sub.cancel_at_period_end === true,
    trialEndsAt: sub.status === "trialing" && sub.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null,
  };
}
