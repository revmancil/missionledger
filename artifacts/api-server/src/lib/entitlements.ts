import { Request, Response, NextFunction } from "express";
import { pool } from "@workspace/db";
import { getUncachableStripeClient } from "./stripeClient";

export type PlanName = "STARTER" | "PROFESSIONAL" | "ENTERPRISE" | "CUSTOM";

// Lowest to highest. These match the Stripe product names, case-insensitively.
const PLAN_NAMES: readonly PlanName[] = ["STARTER", "PROFESSIONAL", "ENTERPRISE", "CUSTOM"];
const INCLUDES_ENTERPRISE: ReadonlySet<PlanName> = new Set<PlanName>(["ENTERPRISE", "CUSTOM"]);

function highestPlan(productNames: string[]): PlanName | null {
  const found = new Set(productNames.map((n) => n.trim().toUpperCase()));
  // Highest tier wins if a customer somehow holds more than one subscription.
  return [...PLAN_NAMES].reverse().find((p) => found.has(p)) ?? null;
}

export interface Entitlements {
  /** Plan the organization is paying for according to Stripe, when that can be determined. */
  stripePlan: PlanName | null;
  /** Set by a platform admin from the admin console. */
  enterpriseOverride: boolean;
  plan: PlanName | null;
  enterprise: boolean;
}

async function planFromSyncedTables(customerId: string): Promise<PlanName | null> {
  try {
    const { rows } = await pool.query(
      `SELECT p.name
         FROM stripe.subscriptions s
         CROSS JOIN LATERAL jsonb_array_elements(
           CASE WHEN jsonb_typeof(s.items -> 'data') = 'array' THEN s.items -> 'data' ELSE '[]'::jsonb END
         ) item
         JOIN stripe.prices pr ON pr.id = item -> 'price' ->> 'id'
         JOIN stripe.products p ON p.id = pr.product
        WHERE s.customer = $1
          AND s.status::text IN ('active', 'trialing', 'past_due')`,
      [customerId],
    );
    return highestPlan(rows.map((r) => String(r.name)));
  } catch (err) {
    // The stripe schema only exists once Stripe sync has run; no schema means no paid plan.
    const code = (err as { code?: string }).code;
    if (code !== "42P01" && code !== "3F000") console.error("[entitlements] Stripe plan lookup failed:", err);
    return null;
  }
}

const PAID_PLAN_CACHE_MS = 5 * 60 * 1000;
const NO_PLAN_CACHE_MS = 30_000;
const livePlans = new Map<string, { plan: PlanName | null; at: number }>();

/** Asks Stripe directly. The synced tables are only filled where Stripe sync runs. */
async function planFromStripeApi(customerId: string): Promise<PlanName | null> {
  const cached = livePlans.get(customerId);
  if (cached && Date.now() - cached.at < (cached.plan ? PAID_PLAN_CACHE_MS : NO_PLAN_CACHE_MS)) {
    return cached.plan;
  }
  try {
    const stripe = await getUncachableStripeClient();
    const options = { timeout: 6_000, maxNetworkRetries: 0 };
    const list = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 20 }, options);
    const productIds = new Set<string>();
    for (const sub of list.data) {
      if (!["active", "trialing", "past_due"].includes(sub.status)) continue;
      for (const item of sub.items.data) {
        const product = item.price.product;
        productIds.add(typeof product === "string" ? product : product.id);
      }
    }
    const products = await Promise.all(
      [...productIds].map((id) => stripe.products.retrieve(id, {}, options)),
    );
    const plan = highestPlan(products.map((p) => ("name" in p ? p.name : "")));
    livePlans.set(customerId, { plan, at: Date.now() });
    return plan;
  } catch (err) {
    console.error("[entitlements] Could not look up the plan in Stripe:", (err as Error).message);
    return cached?.plan ?? null;
  }
}

/** Forget what we last heard from Stripe, e.g. right after the customer changed plans. */
export function forgetCachedPlan(customerId: string): void {
  livePlans.delete(customerId);
}

export async function getEntitlements(companyId: string): Promise<Entitlements> {
  const { rows } = await pool.query(
    `SELECT enterprise_override, stripe_customer_id FROM companies WHERE id = $1 LIMIT 1`,
    [companyId],
  );
  const enterpriseOverride = rows[0]?.enterprise_override === true;
  const customerId = rows[0]?.stripe_customer_id as string | null | undefined;
  const stripePlan = customerId
    ? (await planFromSyncedTables(customerId)) ?? (await planFromStripeApi(customerId))
    : null;
  const plan: PlanName | null = enterpriseOverride && stripePlan !== "CUSTOM" ? "ENTERPRISE" : stripePlan;
  return { stripePlan, enterpriseOverride, plan, enterprise: plan !== null && INCLUDES_ENTERPRISE.has(plan) };
}

/** Route guard for Enterprise-only features. Place after requireAuth. Fails closed. */
export async function requireEnterprise<P = Record<string, string>>(
  req: Request<P>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { enterprise } = await getEntitlements((req as any).user.companyId);
    if (!enterprise) {
      res.status(403).json({ error: "ENTERPRISE_REQUIRED", message: "This feature is part of the Enterprise plan." });
      return;
    }
    next();
  } catch (err) {
    console.error("[entitlements] check failed:", err);
    res.status(503).json({ error: "SERVICE_UNAVAILABLE", message: "Could not verify your plan. Try again in a moment." });
  }
}

/** Route guard for tax IDs, W-9s and (later) payroll. Place after requireAuth, which computes the flag. */
export function requireFinanceAccess<P = Record<string, string>>(
  req: Request<P>,
  res: Response,
  next: NextFunction,
): void {
  if ((req as any).user?.financeAccess !== true) {
    res.status(403).json({ error: "FINANCE_ACCESS_REQUIRED", message: "This requires finance access. Ask a Primary Admin to grant it." });
    return;
  }
  next();
}
