import { Router } from "express";
import { db, pool, companies } from "@workspace/db";
import { eq } from "drizzle-orm";
import { requireAuth, requireAdmin } from "../lib/auth";
import { sendSubscriptionConfirmedEmail } from "../lib/email";
import { getUncachableStripeClient } from "../lib/stripeClient";
import { stripeStorage } from "../lib/stripeStorage";
import { getPublicFrontendBase } from "../lib/frontendUrl";
import { checkSubscriptionIfDue, checkSubscriptionNow } from "../lib/subscriptionSync";
import { describeSubscription, type CurrentPlan } from "../lib/billingPlan";
import { forgetCachedPlan } from "../lib/entitlements";
import { appTrialEnd, firstChargeDate } from "../lib/trial";

const router = Router();

function getLowestMonthlyAmount(plan: { prices: Array<{ unit_amount: number | null; recurring?: { interval: string } | null }> }): number {
  const monthlyPrices = plan.prices.filter((p) => p.recurring?.interval === "month");
  if (monthlyPrices.length > 0) {
    return Math.min(...monthlyPrices.map((p) => p.unit_amount ?? Infinity));
  }
  return plan.prices[0]?.unit_amount ?? Infinity;
}

function sortPlansByLowestPrice(plans: any[]): any[] {
  return plans.slice().sort((a, b) => getLowestMonthlyAmount(a) - getLowestMonthlyAmount(b));
}

/** Every active recurring price the app actually sells — the only IDs checkout may be started with. */
async function purchasablePriceIds(): Promise<Set<string>> {
  const ids = new Set<string>();
  const rows = await stripeStorage.listProductsWithPrices();
  for (const row of rows as any[]) {
    if (row.price_id && row.recurring) ids.add(row.price_id);
  }
  if (ids.size === 0) {
    // Same fallback as /plans when the sync tables are empty.
    const stripe = await getUncachableStripeClient();
    const prices = await stripe.prices.list({ active: true, limit: 100 });
    for (const p of prices.data) if (p.recurring) ids.add(p.id);
  }
  return ids;
}

/** What this customer is paying for, straight from Stripe. Null if they aren't paying or Stripe can't be reached. */
async function loadCurrentPlan(customerId: string | null | undefined): Promise<CurrentPlan | null> {
  if (!customerId) return null;
  try {
    const stripe = await getUncachableStripeClient();
    const list = await stripe.subscriptions.list(
      { customer: customerId, status: "all", limit: 20 },
      { timeout: 6_000, maxNetworkRetries: 0 },
    );
    return describeSubscription(list.data);
  } catch (err: any) {
    console.error("Could not load the current plan from Stripe:", err.message);
    return null;
  }
}

router.get("/plans", async (_req, res) => {
  try {
    const rows = await stripeStorage.listProductsWithPrices();
    const productsMap = new Map<string, any>();
    for (const row of rows as any[]) {
      if (!productsMap.has(row.product_id)) {
        productsMap.set(row.product_id, {
          id: row.product_id,
          name: row.product_name,
          description: row.product_description,
          metadata: row.product_metadata || {},
          prices: [],
        });
      }
      if (row.price_id) {
        productsMap.get(row.product_id).prices.push({
          id: row.price_id,
          unit_amount: row.unit_amount,
          currency: row.currency,
          recurring: row.recurring,
        });
      }
    }

    // If the sync DB is empty, fall back to fetching directly from Stripe API
    if (productsMap.size === 0) {
      const stripe = await getUncachableStripeClient();
      const [products, prices] = await Promise.all([
        stripe.products.list({ active: true, limit: 100 }),
        stripe.prices.list({ active: true, limit: 100 }),
      ]);
      const pricesByProduct = new Map<string, any[]>();
      for (const price of prices.data) {
        const pid = typeof price.product === "string" ? price.product : price.product.id;
        if (!pricesByProduct.has(pid)) pricesByProduct.set(pid, []);
        pricesByProduct.get(pid)!.push({
          id: price.id,
          unit_amount: price.unit_amount,
          currency: price.currency,
          recurring: price.recurring,
        });
      }
      const fallbackPlans = products.data.map((p) => ({
        id: p.id,
        name: p.name,
        description: p.description,
        metadata: p.metadata || {},
        prices: pricesByProduct.get(p.id) || [],
      }));
      return void res.json({ data: sortPlansByLowestPrice(fallbackPlans) });
    }

    res.json({ data: sortPlansByLowestPrice(Array.from(productsMap.values())) });
  } catch (err: any) {
    console.error("Error fetching plans:", err.message);
    res.status(503).json({ error: "Billing not configured", data: [] });
  }
});

router.get("/subscription", requireAuth, async (req, res) => {
  try {
    const { companyId } = (req as any).user;
    let [company] = await db.select().from(companies).where(eq(companies.id, companyId));
    if (!company) return void res.status(404).json({ error: "Company not found" });

    // The app decides whether to show the paywall from this response, so it has to reflect
    // a payment that was just made.
    const checked = await checkSubscriptionIfDue(companyId, company.subscriptionStatus);
    if (checked?.status && checked.status !== company.subscriptionStatus) {
      [company] = await db.select().from(companies).where(eq(companies.id, companyId));
    }

    const { rows: compedRows } = await pool.query(
      `SELECT is_comped, comped_note FROM companies WHERE id = $1 LIMIT 1`,
      [companyId]
    );
    const isComped = compedRows[0]?.is_comped ?? false;
    const compedNote = compedRows[0]?.comped_note ?? null;

    // Opening the billing page is how people come back from changing plans, so don't serve a stale plan.
    if (company.stripeCustomerId) forgetCachedPlan(company.stripeCustomerId);
    const livePlan = !isComped && company.subscriptionStatus === "ACTIVE"
      ? await loadCurrentPlan(company.stripeCustomerId)
      : null;
    // The browser only needs to know which plan to highlight, not Stripe's internal ids.
    const currentPlan = livePlan
      ? {
          priceId: livePlan.priceId,
          productId: livePlan.productId,
          interval: livePlan.interval,
          currentPeriodEnd: livePlan.currentPeriodEnd,
          cancelAtPeriodEnd: livePlan.cancelAtPeriodEnd,
          trialEndsAt: livePlan.trialEndsAt,
        }
      : null;

    let subscription = null;
    if (company.stripeSubscriptionId) {
      // Display detail only, from the sync tables, which may not exist or be current.
      subscription = await stripeStorage.getSubscription(company.stripeSubscriptionId).catch(() => null);
    }

    const trialExpiry = appTrialEnd(company.createdAt);
    const msRemaining = trialExpiry.getTime() - Date.now();
    const daysRemaining = Math.max(0, Math.ceil(msRemaining / (1000 * 60 * 60 * 24)));

    res.json({
      subscriptionStatus: company.subscriptionStatus,
      stripeSubscriptionId: company.stripeSubscriptionId,
      stripeCustomerId: company.stripeCustomerId,
      trialExpiresAt: trialExpiry.toISOString(),
      daysRemaining,
      // When subscribing now would first charge the card. Null means today.
      firstChargeAt: firstChargeDate(company)?.toISOString() ?? null,
      isTrialExpired: company.subscriptionStatus === "TRIAL" && msRemaining <= 0,
      subscription,
      isComped,
      compedNote,
      currentPlan,
    });
  } catch (err: any) {
    console.error("Error fetching subscription:", err.message);
    res.status(500).json({ error: "Failed to load subscription" });
  }
});

router.post("/checkout", requireAuth, requireAdmin, async (req, res) => {
  try {
    const { companyId } = (req as any).user;
    const { priceId } = req.body;
    if (!priceId) return void res.status(400).json({ error: "priceId is required" });
    // Never trust a client-supplied price: it would let a customer check out on any price in
    // the Stripe account (legacy, discounted, or internal ones).
    if (typeof priceId !== "string" || !(await purchasablePriceIds()).has(priceId)) {
      return void res.status(400).json({ error: "That plan is not available." });
    }

    const stripe = await getUncachableStripeClient();

    const [company] = await db.select().from(companies).where(eq(companies.id, companyId));
    if (!company) return void res.status(404).json({ error: "Company not found" });

    if (company.stripeCustomerId && (await checkSubscriptionNow(companyId)).payingInStripe) {
      return void res.status(409).json({
        error: "Your organization already has an active subscription. Refresh the page. To change plans or your card, use Manage Billing.",
      });
    }

    let customerId = company.stripeCustomerId;
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: company.email || undefined,
        name: company.name,
        metadata: { companyId, companyCode: company.companyCode },
      });
      customerId = customer.id;
      await db.update(companies).set({ stripeCustomerId: customerId }).where(eq(companies.id, companyId));
    }

    const base = getPublicFrontendBase(req);
    const firstCharge = firstChargeDate(company);
    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      payment_method_types: ["card"],
      line_items: [{ price: priceId, quantity: 1 }],
      mode: "subscription",
      // Without this Stripe charges at once, ending a free trial the customer was promised.
      ...(firstCharge ? { subscription_data: { trial_end: Math.floor(firstCharge.getTime() / 1000) } } : {}),
      success_url: `${base}/billing?success=1`,
      cancel_url: `${base}/billing?cancelled=1`,
    });

    res.json({ url: session.url });
  } catch (err: any) {
    console.error("Checkout error:", err.message);
    res.status(500).json({ error: "Failed to create checkout session" });
  }
});

// Switch plan or billing interval. Stripe shows the customer the exact prorated amounts on its
// own confirmation page and only changes anything once they confirm there.
router.post("/change-plan", requireAuth, requireAdmin, async (req, res) => {
  try {
    const { companyId } = (req as any).user;
    const { priceId } = req.body ?? {};
    if (typeof priceId !== "string" || !priceId || !(await purchasablePriceIds()).has(priceId)) {
      return void res.status(400).json({ error: "That plan is not available." });
    }

    const [company] = await db.select().from(companies).where(eq(companies.id, companyId));
    if (!company) return void res.status(404).json({ error: "Company not found" });
    const current = await loadCurrentPlan(company.stripeCustomerId);
    if (!company.stripeCustomerId || !current) {
      return void res.status(409).json({ error: "There's no active subscription to change. Choose a plan to subscribe instead." });
    }
    if (current.priceId === priceId) {
      return void res.status(400).json({ error: "That's already your plan." });
    }

    const stripe = await getUncachableStripeClient();
    // Stripe's plan-change page ends a free trial and charges at once, so during a trial the
    // plan is changed here instead, keeping the date of the first charge.
    if (current.trialEndsAt) {
      await stripe.subscriptions.update(current.subscriptionId, {
        items: [{ id: current.itemId, price: priceId, quantity: 1 }],
        trial_end: Math.floor(Date.parse(current.trialEndsAt) / 1000),
        proration_behavior: "none",
      });
      forgetCachedPlan(company.stripeCustomerId);
      return void res.json({ changed: true });
    }
    const session = await stripe.billingPortal.sessions.create({
      customer: company.stripeCustomerId,
      return_url: `${getPublicFrontendBase(req)}/billing`,
      flow_data: {
        type: "subscription_update_confirm",
        subscription_update_confirm: {
          subscription: current.subscriptionId,
          items: [{ id: current.itemId, price: priceId, quantity: 1 }],
        },
      },
    });
    res.json({ url: session.url });
  } catch (err: any) {
    console.error("Change plan error:", err.message);
    res.status(502).json({
      error: "We couldn't open plan changes right now. Use Manage Billing, or contact support and we'll switch it for you.",
    });
  }
});

router.post("/portal", requireAuth, requireAdmin, async (req, res) => {
  try {
    const { companyId } = (req as any).user;
    const [company] = await db.select().from(companies).where(eq(companies.id, companyId));
    if (!company) return void res.status(404).json({ error: "Company not found" });
    if (!company.stripeCustomerId) return void res.status(400).json({ error: "No Stripe customer. Subscribe first." });

    const stripe = await getUncachableStripeClient();
    const base = getPublicFrontendBase(req);
    // The full portal offers plan switching, which would end a free trial and charge at once.
    // During a trial, open it on one task only.
    const current = await loadCurrentPlan(company.stripeCustomerId);
    if (current?.trialEndsAt && req.body?.action === "resume") {
      await stripe.subscriptions.update(current.subscriptionId, { cancel_at_period_end: false });
      forgetCachedPlan(company.stripeCustomerId);
      return void res.json({ resumed: true });
    }
    const trialFlow = !current?.trialEndsAt ? null
      : req.body?.action === "cancel"
      ? { type: "subscription_cancel" as const, subscription_cancel: { subscription: current.subscriptionId } }
      : { type: "payment_method_update" as const };
    const session = await stripe.billingPortal.sessions.create({
      customer: company.stripeCustomerId,
      return_url: `${base}/billing`,
      ...(trialFlow ? { flow_data: trialFlow } : {}),
    });

    res.json({ url: session.url });
  } catch (err: any) {
    console.error("Portal error:", err.message);
    res.status(500).json({ error: "Failed to open billing portal" });
  }
});

router.post("/notify-subscribed", requireAuth, requireAdmin, async (req, res) => {
  try {
    const { companyId } = (req as any).user;
    const [company] = await db.select({ name: companies.name, email: companies.email, subscriptionStatus: companies.subscriptionStatus }).from(companies).where(eq(companies.id, companyId)).limit(1);
    if (!company) return void res.status(404).json({ error: "Company not found" });
    if (company.subscriptionStatus !== "ACTIVE") return void res.json({ ok: true, skipped: true });

    const adminEmail = (req as any).user.email;
    if (adminEmail) {
      const { rows } = await pool.query(`SELECT stripe_customer_id FROM companies WHERE id = $1`, [companyId]);
      const current = await loadCurrentPlan(rows[0]?.stripe_customer_id);
      await sendSubscriptionConfirmedEmail(adminEmail, company.name, current?.trialEndsAt ?? null);
    }
    res.json({ ok: true });
  } catch (err: any) {
    console.error("Notify subscribed error:", err.message);
    res.status(500).json({ error: "Failed to send confirmation email" });
  }
});

export default router;
