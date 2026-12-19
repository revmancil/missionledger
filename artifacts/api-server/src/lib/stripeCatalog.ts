import type Stripe from "stripe";
import {
  CURRENCY, FOUNDING, INTERVALS, PLANS, PLAN_KEYS,
  couponId, discountCents, formatUsd, lookupKey,
  type BillingInterval, type PlanKey,
} from "@workspace/pricing";

/**
 * The bridge between the price list in @workspace/pricing and what exists in Stripe.
 *
 * Reading never changes Stripe. Only provisionCatalog with apply=true writes, it is only run
 * by hand (see seeds/stripe-products.ts), and it never archives or re-prices anything.
 */

export const PORTAL_MARKER = "founding50";

export interface CatalogPrice {
  plan: PlanKey;
  interval: BillingInterval;
  priceId: string;
  productId: string;
}

export interface Catalog {
  prices: CatalogPrice[];
  /** Why a price can't be sold. Empty when all six are usable. */
  problems: string[];
}

const CACHE_MS = 5 * 60 * 1000;
// The plan list is public, so an unprovisioned account must not mean a Stripe call per visit.
const BROKEN_CACHE_MS = 30 * 1000;
let cached: { at: number; catalog: Catalog } | null = null;

export function forgetCatalog(): void {
  cached = null;
}

export async function resolveCatalog(stripe: Stripe): Promise<Catalog> {
  if (cached && Date.now() - cached.at < (cached.catalog.problems.length ? BROKEN_CACHE_MS : CACHE_MS)) return cached.catalog;

  const keys = PLAN_KEYS.flatMap((p) => INTERVALS.map((i) => lookupKey(p, i)));
  const list = await stripe.prices.list({ lookup_keys: keys, active: true, limit: 20, expand: ["data.product"] });
  const byKey = new Map(list.data.map((p) => [p.lookup_key, p]));

  const catalog: Catalog = { prices: [], problems: [] };
  for (const plan of PLAN_KEYS) {
    for (const interval of INTERVALS) {
      const label = `${PLANS[plan].name} ${interval === "year" ? "annual" : "monthly"}`;
      const price = byKey.get(lookupKey(plan, interval));
      if (!price) {
        catalog.problems.push(`${label}: no active Stripe price with lookup key ${lookupKey(plan, interval)}.`);
        continue;
      }
      const product = price.product as Stripe.Product;
      const wrong =
        price.unit_amount !== PLANS[plan].standard[interval] ? `is ${formatUsd(price.unit_amount ?? 0)}, not ${formatUsd(PLANS[plan].standard[interval])}`
        : price.currency !== CURRENCY ? `is in ${price.currency}`
        : price.recurring?.interval !== interval || (price.recurring?.interval_count ?? 1) !== 1 ? "has the wrong billing interval"
        : product.name.trim().toLowerCase() !== PLANS[plan].name.toLowerCase() ? `belongs to the product "${product.name}"`
        : null;
      if (wrong) catalog.problems.push(`${label}: the Stripe price ${wrong}.`);
      else catalog.prices.push({ plan, interval, priceId: price.id, productId: product.id });
    }
  }
  cached = { at: Date.now(), catalog };
  return catalog;
}

export async function catalogPrice(stripe: Stripe, plan: PlanKey, interval: BillingInterval): Promise<CatalogPrice | null> {
  const { prices } = await resolveCatalog(stripe);
  return prices.find((p) => p.plan === plan && p.interval === interval) ?? null;
}

/** True when the coupon takes exactly the official amount off exactly the right thing. */
function couponMatches(c: Stripe.Coupon, plan: PlanKey, interval: BillingInterval, productId: string): boolean {
  return (
    c.valid !== false &&
    c.amount_off === discountCents(plan, interval) &&
    c.currency === CURRENCY &&
    (interval === "month"
      ? c.duration === "repeating" && c.duration_in_months === FOUNDING.introMonths
      : c.duration === "once") &&
    (c.applies_to?.products ?? []).length === 1 &&
    c.applies_to!.products[0] === productId
  );
}

async function findCoupon(stripe: Stripe, id: string): Promise<Stripe.Coupon | null> {
  try {
    return await stripe.coupons.retrieve(id, { expand: ["applies_to"] });
  } catch (err: any) {
    if (err?.code === "resource_missing" || err?.statusCode === 404) return null;
    throw err;
  }
}

export async function findFoundingPortal(stripe: Stripe): Promise<string | null> {
  const list = await stripe.billingPortal.configurations.list({ active: true, limit: 100 });
  const found = list.data.find(
    (c) => c.metadata?.missionledger === PORTAL_MARKER && c.features.subscription_update.enabled === false,
  );
  return found?.id ?? null;
}

/** Everything that must be right in Stripe before the campaign may be switched on. */
export async function foundingPreflight(stripe: Stripe): Promise<string[]> {
  forgetCatalog();
  const catalog = await resolveCatalog(stripe);
  const problems = [...catalog.problems];
  for (const p of catalog.prices) {
    const coupon = await findCoupon(stripe, couponId(p.plan, p.interval));
    if (!coupon) problems.push(`Coupon ${couponId(p.plan, p.interval)} does not exist.`);
    else if (!couponMatches(coupon, p.plan, p.interval, p.productId)) {
      problems.push(`Coupon ${coupon.id} does not match the official discount.`);
    }
  }
  if (!(await findFoundingPortal(stripe))) {
    problems.push("The billing portal configuration for founding members does not exist.");
  }
  return problems;
}

export interface ProvisionStep {
  action: "ok" | "create" | "label" | "problem";
  detail: string;
}

/**
 * Creates whatever is missing. With apply=false nothing is written and the steps describe
 * what would happen.
 */
export async function provisionCatalog(stripe: Stripe, apply: boolean): Promise<ProvisionStep[]> {
  const steps: ProvisionStep[] = [];
  const products: Stripe.Product[] = [];
  for await (const p of stripe.products.list({ active: true, limit: 100 })) products.push(p);

  for (const planKey of PLAN_KEYS) {
    const plan = PLANS[planKey];
    const named = products.filter((p) => p.name.trim().toLowerCase() === plan.name.toLowerCase());
    if (named.length > 1) {
      steps.push({ action: "problem", detail: `There are ${named.length} active products named "${plan.name}". Archive the unused one by hand, then run this again.` });
      continue;
    }
    // Entitlements go by product name, so the existing product is reused.
    let productId = named[0]?.id ?? null;
    if (productId) steps.push({ action: "ok", detail: `Product ${plan.name} (${productId})` });
    else {
      steps.push({ action: "create", detail: `Product ${plan.name}` });
      if (apply) productId = (await stripe.products.create({ name: plan.name, description: plan.blurb })).id;
    }

    for (const interval of INTERVALS) {
      const amount = plan.standard[interval];
      const key = lookupKey(planKey, interval);
      const label = `${plan.name} ${interval}ly price ${formatUsd(amount)}`;
      const fits = (p: Stripe.Price) =>
        p.unit_amount === amount && p.currency === CURRENCY && p.recurring?.interval === interval &&
        (p.recurring?.interval_count ?? 1) === 1 && p.product === productId;

      const keyed = (await stripe.prices.list({ lookup_keys: [key], limit: 1 })).data[0];
      if (keyed && keyed.active && fits(keyed)) {
        steps.push({ action: "ok", detail: `${label} (${keyed.id})` });
        continue;
      }
      const existing = productId
        ? (await stripe.prices.list({ product: productId, active: true, limit: 100 })).data.find(fits)
        : undefined;
      if (existing) {
        steps.push({ action: "label", detail: `${label}: give ${existing.id} the lookup key ${key}` });
        if (apply) await stripe.prices.update(existing.id, { lookup_key: key, transfer_lookup_key: true });
        continue;
      }
      steps.push({ action: "create", detail: `${label}, lookup key ${key}` });
      if (apply) {
        await stripe.prices.create({
          product: productId!, unit_amount: amount, currency: CURRENCY,
          recurring: { interval }, lookup_key: key, transfer_lookup_key: true,
        });
      }
    }

    for (const interval of INTERVALS) {
      const id = couponId(planKey, interval);
      const off = discountCents(planKey, interval);
      const term = interval === "month" ? `for ${FOUNDING.introMonths} months` : "on the first annual invoice";
      const coupon = await findCoupon(stripe, id);
      if (coupon) {
        steps.push(
          productId && couponMatches(coupon, planKey, interval, productId)
            ? { action: "ok", detail: `Coupon ${id}` }
            : { action: "problem", detail: `Coupon ${id} exists but does not match. Coupons can't be edited: check who uses it, delete it in Stripe, then run this again.` },
        );
        continue;
      }
      steps.push({ action: "create", detail: `Coupon ${id}: ${formatUsd(off)} off ${term}` });
      if (apply) {
        await stripe.coupons.create({
          id,
          name: `Founding 50: ${plan.name} ${interval}ly`,
          amount_off: off,
          currency: CURRENCY,
          applies_to: { products: [productId!] },
          ...(interval === "month"
            ? { duration: "repeating" as const, duration_in_months: FOUNDING.introMonths }
            : { duration: "once" as const }),
        });
      }
    }
  }

  if (await findFoundingPortal(stripe)) steps.push({ action: "ok", detail: "Founding billing portal configuration" });
  else {
    steps.push({ action: "create", detail: "Billing portal configuration for founding members (card, invoices, cancel; no plan switching)" });
    if (apply) {
      await stripe.billingPortal.configurations.create({
        metadata: { missionledger: PORTAL_MARKER },
        business_profile: { headline: "MissionLedger Founding 50 billing" },
        features: {
          invoice_history: { enabled: true },
          payment_method_update: { enabled: true },
          subscription_cancel: { enabled: true, mode: "at_period_end" },
          subscription_update: { enabled: false },
        },
      });
    }
  }

  if (apply) forgetCatalog();
  return steps;
}
