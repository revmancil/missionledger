import { Router, type Request } from "express";
import type Stripe from "stripe";
import { db, pool, companies } from "@workspace/db";
import { eq } from "drizzle-orm";
import {
  CURRENCY, PLANS, PLAN_KEYS, INTERVALS, isInterval, isPlanKey, planByName,
  type BillingInterval, type PlanKey,
} from "@workspace/pricing";
import { requireAuth, requireAdmin } from "../lib/auth";
import { getUncachableStripeClient } from "../lib/stripeClient";
import { stripeStorage } from "../lib/stripeStorage";
import { getPublicFrontendBase } from "../lib/frontendUrl";
import { checkSubscriptionIfDue, checkSubscriptionNow } from "../lib/subscriptionSync";
import { describeSubscription, type CurrentPlan } from "../lib/billingPlan";
import { forgetCachedPlan } from "../lib/entitlements";
import { resolveCatalog, findFoundingPortal } from "../lib/stripeCatalog";
import {
  FoundingUnavailable, INELIGIBLE_MESSAGE, availability, checkEligibility, confirmFromSession,
  discountActive, membershipFor, reconcileReservation, startFoundingCheckout,
  type MembershipRow,
} from "../lib/founding";
import { acquisitionSource, orgAttribution } from "../lib/attribution";
import { queueEmail, deliverSoon } from "../lib/notifications";

const router = Router();

const SUPPORT_CHANGE =
  "Your organization is in its founding pricing period, so plan and billing changes are handled by our support team. " +
  "Use the Help button and we'll keep your founding terms intact.";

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

async function companyById(companyId: string) {
  const [company] = await db.select().from(companies).where(eq(companies.id, companyId));
  return company ?? null;
}

/** A request names a plan and interval. A price id is accepted only if it is one we sell. */
async function requestedPlan(stripe: Stripe, body: any): Promise<{ plan: PlanKey; interval: BillingInterval; priceId: string | null } | null> {
  const { prices } = await resolveCatalog(stripe);
  if (isPlanKey(body?.plan) && isInterval(body?.interval)) {
    const found = prices.find((p) => p.plan === body.plan && p.interval === body.interval);
    return { plan: body.plan, interval: body.interval, priceId: found?.priceId ?? null };
  }
  const byId = typeof body?.priceId === "string" ? prices.find((p) => p.priceId === body.priceId) : undefined;
  return byId ? { plan: byId.plan, interval: byId.interval, priceId: byId.priceId } : null;
}

const NOT_AVAILABLE = "That plan is not available.";
const BEING_UPDATED = "That plan is being updated. Please try again shortly.";

/** The official plans, with the Stripe price behind each one when it has been provisioned. */
router.get("/plans", async (_req, res) => {
  let prices: Awaited<ReturnType<typeof resolveCatalog>>["prices"] = [];
  try {
    prices = (await resolveCatalog(await getUncachableStripeClient())).prices;
  } catch (err: any) {
    console.error("Error reading prices from Stripe:", err.message);
  }
  res.json({
    data: PLAN_KEYS.map((key) => {
      const plan = PLANS[key];
      const mine = prices.filter((p) => p.plan === key);
      return {
        id: mine[0]?.productId ?? key,
        key,
        name: plan.name,
        description: plan.blurb,
        metadata: { features: plan.features.join("|"), featured: String(plan.popular) },
        prices: INTERVALS.map((interval) => ({
          id: mine.find((p) => p.interval === interval)?.priceId ?? "",
          unit_amount: plan.standard[interval],
          founding_amount: plan.founding[interval],
          currency: CURRENCY,
          recurring: { interval },
        })),
      };
    }),
  });
});

/** Founding terms as they apply to this organization, for the billing page. */
async function foundingView(stripe: Stripe | null, member: MembershipRow) {
  let currentAmountDueCents: number | null = null;
  if (stripe && member.stripe_subscription_id && member.status !== "CANCELLED" && !member.cancel_at_period_end) {
    try {
      const upcoming = await stripe.invoices.retrieveUpcoming({ subscription: member.stripe_subscription_id });
      currentAmountDueCents = upcoming.amount_due;
    } catch (err: any) {
      console.error("Could not preview the next invoice:", err.message);
    }
  }
  return {
    memberNumber: member.member_number,
    status: member.status,
    plan: member.plan,
    interval: member.billing_interval,
    discountActive: discountActive(member),
    discountEndsAt: member.discount_ends_at,
    standardPriceCents: member.standard_price_cents,
    foundingPriceCents: member.founding_price_cents,
    nextRenewalAt: member.cancel_at_period_end || member.status === "CANCELLED" ? null : member.current_period_end,
    nextAmountCents: currentAmountDueCents,
    totalSavingsCents: member.discount_granted_cents,
  };
}

async function foundingOffer(stripe: Stripe | null, companyId: string) {
  const now = await availability();
  if (now.status !== "ACTIVE" || !stripe) return { open: false, eligible: false, remaining: now.remaining, reason: null };
  // An organization that already holds a spot can still finish its checkout when none are left.
  const held = (await membershipFor(companyId))?.status === "RESERVED";
  const ineligible = await checkEligibility(stripe, companyId);
  const reason = ineligible ?? (now.remaining === 0 && !held ? "FULL" : null);
  return { open: true, eligible: !reason, remaining: now.remaining, reason: reason ? INELIGIBLE_MESSAGE[reason] : null };
}

router.get("/subscription", requireAuth, async (req, res) => {
  try {
    const { companyId } = (req as any).user;
    let company = await companyById(companyId);
    if (!company) return void res.status(404).json({ error: "Company not found" });

    // The app decides whether to show the paywall from this response, so it has to reflect
    // a payment that was just made.
    const checked = await checkSubscriptionIfDue(companyId, company.subscriptionStatus);
    if (checked?.status && checked.status !== company.subscriptionStatus) {
      company = (await companyById(companyId))!;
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
    let planName: string | null = null;
    if (livePlan) {
      try {
        planName = (await (await getUncachableStripeClient()).products.retrieve(livePlan.productId)).name;
      } catch (err: any) {
        console.error("Could not load the plan name:", err.message);
      }
    }
    // The browser only needs to know which plan to highlight, not Stripe's internal ids.
    const currentPlan = livePlan
      ? {
          name: planName,
          priceId: livePlan.priceId,
          productId: livePlan.productId,
          interval: livePlan.interval,
          unitAmount: livePlan.unitAmount,
          currentPeriodEnd: livePlan.currentPeriodEnd,
          cancelAtPeriodEnd: livePlan.cancelAtPeriodEnd,
        }
      : null;

    // Founding details must never stop the page (and the paywall decision) from loading.
    let founding = null;
    let offer = null;
    try {
      const stripe = await getUncachableStripeClient().catch(() => null);
      const member = await membershipFor(companyId);
      if (member && member.member_number !== null) founding = await foundingView(stripe, member);
      else if (!isComped && !livePlan) offer = await foundingOffer(stripe, companyId);
    } catch (err: any) {
      console.error("Could not load founding details:", err.message);
    }

    let subscription = null;
    if (company.stripeSubscriptionId) {
      // Display detail only, from the sync tables, which may not exist or be current.
      subscription = await stripeStorage.getSubscription(company.stripeSubscriptionId).catch(() => null);
    }

    const trialExpiry = new Date(company.createdAt);
    trialExpiry.setDate(trialExpiry.getDate() + 14);
    const msRemaining = trialExpiry.getTime() - Date.now();
    const daysRemaining = Math.max(0, Math.ceil(msRemaining / (1000 * 60 * 60 * 24)));

    res.json({
      subscriptionStatus: company.subscriptionStatus,
      stripeSubscriptionId: company.stripeSubscriptionId,
      stripeCustomerId: company.stripeCustomerId,
      trialExpiresAt: trialExpiry.toISOString(),
      daysRemaining,
      isTrialExpired: company.subscriptionStatus === "TRIAL" && msRemaining <= 0,
      subscription,
      isComped,
      compedNote,
      currentPlan,
      founding,
      foundingOffer: offer,
    });
  } catch (err: any) {
    console.error("Error fetching subscription:", err.message);
    res.status(500).json({ error: "Failed to load subscription" });
  }
});

/** Closes any other payment page still open for this customer, so two can't both be paid. */
async function expireOpenSessions(stripe: Stripe, customerId: string): Promise<void> {
  const open = await stripe.checkout.sessions.list({ customer: customerId, status: "open", limit: 20 });
  for (const s of open.data) {
    if (!s.metadata?.membershipId) await stripe.checkout.sessions.expire(s.id).catch(() => {});
  }
}

const returnUrls = (req: Request) => {
  const base = getPublicFrontendBase(req);
  return {
    successUrl: `${base}/billing?success=1&session_id={CHECKOUT_SESSION_ID}`,
    cancelUrl: `${base}/billing?cancelled=1`,
  };
};

router.post("/checkout", requireAuth, requireAdmin, async (req, res) => {
  try {
    const { companyId, id: userId } = (req as any).user;
    const stripe = await getUncachableStripeClient();
    // Never trust a client-supplied price: it would let a customer check out on any price in
    // the Stripe account (legacy, discounted, or internal ones).
    const wanted = await requestedPlan(stripe, req.body);
    if (!wanted) return void res.status(400).json({ error: NOT_AVAILABLE });
    if (!wanted.priceId) return void res.status(503).json({ error: BEING_UPDATED });

    const company = await companyById(companyId);
    if (!company) return void res.status(404).json({ error: "Company not found" });
    const { rows: comp } = await pool.query(`SELECT is_comped FROM companies WHERE id = $1`, [companyId]);
    if (comp[0]?.is_comped) return void res.status(409).json({ error: "Your organization has complimentary access, so there's nothing to buy." });

    if (company.stripeCustomerId && (await checkSubscriptionNow(companyId)).payingInStripe) {
      return void res.status(409).json({
        error: "Your organization already has an active subscription. Refresh the page. To change plans or your card, use Manage Billing.",
      });
    }

    let customerId = company.stripeCustomerId;
    if (!customerId) {
      const customer = await stripe.customers.create(
        {
          email: company.email || undefined,
          name: company.name,
          metadata: { companyId, companyCode: company.companyCode },
        },
        { idempotencyKey: `customer-${companyId}` },
      );
      customerId = customer.id;
      await db.update(companies).set({ stripeCustomerId: customerId }).where(eq(companies.id, companyId));
    }
    await expireOpenSessions(stripe, customerId);

    const urls = returnUrls(req);
    // The discount is applied whenever the organization qualifies. If the page promised it and
    // it is gone, say so rather than charging more than was shown.
    const expectsFounding = req.body?.founding === true;
    if ((await availability()).status === "ACTIVE") {
      try {
        const attribution = await orgAttribution(companyId);
        const url = await startFoundingCheckout(stripe, {
          companyId, customerId, plan: wanted.plan, interval: wanted.interval, actorId: userId,
          ...urls,
          attribution: attribution as Record<string, unknown> | null,
          source: acquisitionSource(attribution?.first ?? null, attribution?.last ?? null),
        });
        return void res.json({ url, founding: true });
      } catch (err) {
        if (!(err instanceof FoundingUnavailable)) throw err;
        if (expectsFounding || err.reason === "IN_PROGRESS" || err.reason === "NOT_CONFIGURED") {
          return void res.status(409).json({ error: err.message, code: "FOUNDING_UNAVAILABLE" });
        }
      }
    } else if (expectsFounding) {
      return void res.status(409).json({ error: INELIGIBLE_MESSAGE.PROGRAM_NOT_OPEN, code: "FOUNDING_UNAVAILABLE" });
    }

    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      payment_method_types: ["card"],
      line_items: [{ price: wanted.priceId, quantity: 1 }],
      mode: "subscription",
      metadata: { companyId },
      success_url: urls.successUrl,
      cancel_url: urls.cancelUrl,
    });
    res.json({ url: session.url, founding: false });
  } catch (err: any) {
    console.error("Checkout error:", err.message);
    res.status(500).json({ error: "Failed to create checkout session" });
  }
});

/** The customer backed out of the payment page: give the held spot back now. */
router.post("/checkout/cancel", requireAuth, requireAdmin, async (req, res) => {
  try {
    const member = await membershipFor((req as any).user.companyId);
    if (member?.status === "RESERVED") {
      await reconcileReservation(await getUncachableStripeClient(), member, { type: "ORG_ADMIN", id: (req as any).user.id }, true);
    }
    res.json({ ok: true });
  } catch (err: any) {
    console.error("Checkout cancel error:", err.message);
    res.json({ ok: false }); // the reservation expires on its own
  }
});

/** The customer came back from paying. Confirms without waiting for the webhook. */
router.post("/checkout/confirm", requireAuth, requireAdmin, async (req, res) => {
  try {
    const { companyId } = (req as any).user;
    const sessionId = req.body?.sessionId;
    if (typeof sessionId !== "string" || !/^cs_[A-Za-z0-9_]+$/.test(sessionId)) {
      return void res.status(400).json({ error: "A checkout session is required." });
    }
    const company = await companyById(companyId);
    const stripe = await getUncachableStripeClient();
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    const customer = typeof session.customer === "string" ? session.customer : session.customer?.id;
    if (!company?.stripeCustomerId || customer !== company.stripeCustomerId) {
      return void res.status(404).json({ error: "That checkout wasn't found." });
    }
    const paid = session.status === "complete" && session.payment_status === "paid";
    if (paid) {
      if (session.metadata?.membershipId) await confirmFromSession(stripe, session.id, { type: "ORG_ADMIN", id: (req as any).user.id });
      await checkSubscriptionNow(companyId);
      const subscription = typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
      await queueEmail({ key: `subscribed:${subscription}`, companyId, kind: "PAYMENT_CONFIRMED", data: { amountCents: session.amount_total } });
      deliverSoon();
    }
    res.json({ paid });
  } catch (err: any) {
    console.error("Checkout confirm error:", err.message);
    res.status(502).json({ error: "We couldn't confirm the payment yet. It will update shortly." });
  }
});

// Switch plan or billing interval. Stripe shows the customer the exact prorated amounts on its
// own confirmation page and only changes anything once they confirm there.
router.post("/change-plan", requireAuth, requireAdmin, async (req, res) => {
  try {
    const { companyId } = (req as any).user;
    const stripe = await getUncachableStripeClient();
    const wanted = await requestedPlan(stripe, req.body);
    if (!wanted) return void res.status(400).json({ error: NOT_AVAILABLE });
    if (!wanted.priceId) return void res.status(503).json({ error: BEING_UPDATED });

    // A fixed-amount founding discount would mis-price a different plan.
    if (discountActive(await membershipFor(companyId))) {
      return void res.status(409).json({ error: SUPPORT_CHANGE, code: "FOUNDING_SUPPORT" });
    }

    const company = await companyById(companyId);
    if (!company) return void res.status(404).json({ error: "Company not found" });
    const current = await loadCurrentPlan(company.stripeCustomerId);
    if (!company.stripeCustomerId || !current) {
      return void res.status(409).json({ error: "There's no active subscription to change. Choose a plan to subscribe instead." });
    }
    // Same plan and interval at an older price: they keep what they have.
    const product = await stripe.products.retrieve(current.productId);
    if (current.priceId === wanted.priceId ||
        (planByName(product.name)?.key === wanted.plan && current.interval === wanted.interval)) {
      return void res.status(400).json({ error: "That's already your plan." });
    }

    const session = await stripe.billingPortal.sessions.create({
      customer: company.stripeCustomerId,
      return_url: `${getPublicFrontendBase(req)}/billing`,
      flow_data: {
        type: "subscription_update_confirm",
        subscription_update_confirm: {
          subscription: current.subscriptionId,
          items: [{ id: current.itemId, price: wanted.priceId, quantity: 1 }],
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
    const company = await companyById(companyId);
    if (!company) return void res.status(404).json({ error: "Company not found" });
    if (!company.stripeCustomerId) return void res.status(400).json({ error: "No Stripe customer. Subscribe first." });

    const stripe = await getUncachableStripeClient();
    let configuration: string | undefined;
    if (discountActive(await membershipFor(companyId))) {
      // Without the restricted portal, founding members could switch plans and keep the discount.
      configuration = (await findFoundingPortal(stripe)) ?? undefined;
      if (!configuration) {
        console.error("The founding billing portal configuration is missing. Run stripe:provision.");
        return void res.status(503).json({ error: "Billing management is briefly unavailable. Contact support for card or cancellation changes." });
      }
    }
    const session = await stripe.billingPortal.sessions.create({
      customer: company.stripeCustomerId,
      return_url: `${getPublicFrontendBase(req)}/billing`,
      ...(configuration ? { configuration } : {}),
    });

    res.json({ url: session.url });
  } catch (err: any) {
    console.error("Portal error:", err.message);
    res.status(500).json({ error: "Failed to open billing portal" });
  }
});

export default router;
