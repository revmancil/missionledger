/**
 * Founding 50 memberships: who is eligible, holding a spot during checkout, confirming it on
 * payment, and keeping it in step with Stripe afterwards.
 *
 * The rules that stop overselling:
 *  - the campaign row is locked while spots are counted and taken;
 *  - every reservation counts, even an expired one, until Stripe confirms its payment page is
 *    closed and unpaid;
 *  - a membership number is given only for a confirmed payment and is never reused.
 *
 * Stripe is always asked for the current state rather than trusting an event's copy, so
 * duplicate and out-of-order deliveries are harmless.
 */
import type Stripe from "stripe";
import { pool } from "@workspace/db";
import {
  FOUNDING, PLANS, couponId, introDisclosure,
  type BillingInterval, type PlanKey,
} from "@workspace/pricing";
import { catalogPrice } from "./stripeCatalog";
import { queueEmail } from "./notifications";

const CAMPAIGN = FOUNDING.campaignId;

/** The part of a database client used here (the api-server has no direct pg types). */
interface PoolClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
  release(): void;
}

export type ActorType = "SYSTEM" | "STRIPE" | "ORG_ADMIN" | "PLATFORM_ADMIN";
export interface Actor { type: ActorType; id?: string | null }
export const SYSTEM: Actor = { type: "SYSTEM" };

export type CampaignStatus = "DRAFT" | "ACTIVE" | "PAUSED" | "CLOSED";

export interface MembershipRow {
  id: string;
  company_id: string;
  member_number: number | null;
  status: "RESERVED" | "RELEASED" | "ACTIVE" | "PAST_DUE" | "CANCELLED" | "REFUNDED" | "COMPLETED";
  plan: PlanKey;
  billing_interval: BillingInterval;
  standard_price_cents: number;
  founding_price_cents: number;
  ein_digits: string | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_checkout_session_id: string | null;
  reservation_expires_at: Date | null;
  enrolled_at: Date | null;
  first_payment_at: Date | null;
  discount_ends_at: Date | null;
  current_period_end: Date | null;
  cancel_at_period_end: boolean;
  cancelled_at: Date | null;
  last_payment_failed_at: Date | null;
  discount_granted_cents: number;
  acquisition_source: string | null;
  created_at: Date;
  updated_at: Date;
}

type Db = Pick<PoolClient, "query">;

export async function audit(
  db: Db,
  entry: { companyId?: string | null; membershipId?: string | null; action: string; actor: Actor; details?: Record<string, unknown> },
): Promise<void> {
  await db.query(
    `INSERT INTO founding_audit_log (campaign_id, company_id, membership_id, action, actor_type, actor_id, details)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [CAMPAIGN, entry.companyId ?? null, entry.membershipId ?? null, entry.action, entry.actor.type,
      entry.actor.id ?? null, entry.details ? JSON.stringify(entry.details) : null],
  );
}

async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = (await pool.connect()) as unknown as PoolClient;
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Everyone who changes the count takes this lock first. */
async function lockCampaign(db: Db): Promise<{ status: CampaignStatus; capacity: number }> {
  const { rows } = await db.query(`SELECT status, capacity FROM founding_campaigns WHERE id = $1 FOR UPDATE`, [CAMPAIGN]);
  if (!rows[0]) throw new Error("The Founding 50 campaign record is missing.");
  return rows[0] as { status: CampaignStatus; capacity: number };
}

export interface Availability {
  status: CampaignStatus;
  capacity: number;
  confirmed: number;
  reserved: number;
  remaining: number;
}

export async function availability(): Promise<Availability> {
  const { rows } = await pool.query(
    `SELECT c.status, c.capacity,
            (SELECT COUNT(*)::int FROM founding_memberships m WHERE m.campaign_id = c.id AND m.member_number IS NOT NULL) AS confirmed,
            (SELECT COUNT(*)::int FROM founding_memberships m WHERE m.campaign_id = c.id AND m.status = 'RESERVED') AS reserved
       FROM founding_campaigns c WHERE c.id = $1`,
    [CAMPAIGN],
  );
  const r = rows[0];
  if (!r) throw new Error("The Founding 50 campaign record is missing.");
  return {
    status: r.status, capacity: r.capacity, confirmed: r.confirmed, reserved: r.reserved,
    remaining: Math.max(0, r.capacity - r.confirmed - r.reserved),
  };
}

export async function membershipFor(companyId: string): Promise<MembershipRow | null> {
  const { rows } = await pool.query(
    `SELECT * FROM founding_memberships WHERE campaign_id = $1 AND company_id = $2`, [CAMPAIGN, companyId],
  );
  return (rows[0] as MembershipRow) ?? null;
}

/** True while the introductory price is still running, which is when plan changes need support. */
export function discountActive(m: MembershipRow | null, now = new Date()): boolean {
  return !!m && m.member_number !== null && (m.status === "ACTIVE" || m.status === "PAST_DUE") &&
    (!m.discount_ends_at || m.discount_ends_at > now);
}

export type Ineligible =
  | "COMPED" | "ALREADY_MEMBER" | "HAS_SUBSCRIBED" | "SAME_ORGANIZATION" | "PROGRAM_NOT_OPEN" | "FULL";

export const INELIGIBLE_MESSAGE: Record<Ineligible, string> = {
  COMPED: "Complimentary accounts aren't part of the Founding 50 Program.",
  ALREADY_MEMBER: "Your organization has already used its founding membership.",
  HAS_SUBSCRIBED: "Founding pricing is for an organization's first paid subscription.",
  SAME_ORGANIZATION: "An organization with this EIN already has a founding membership or a subscription.",
  PROGRAM_NOT_OPEN: "The Founding 50 Program isn't open right now.",
  FULL: "All founding memberships are taken or being claimed right now.",
};

const einDigits = (ein: string | null | undefined): string | null => {
  const d = (ein ?? "").replace(/\D/g, "");
  return d.length === 9 && !/^(\d)\1{8}$/.test(d) ? d : null;
};

interface CompanyFacts {
  id: string;
  is_comped: boolean;
  subscription_status: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  ein: string | null;
}

async function companyFacts(companyId: string): Promise<CompanyFacts> {
  const { rows } = await pool.query(
    `SELECT id, is_comped, subscription_status, stripe_customer_id, stripe_subscription_id, ein
       FROM companies WHERE id = $1`, [companyId],
  );
  if (!rows[0]) throw new Error("Organization not found");
  return rows[0] as CompanyFacts;
}

/** Has this Stripe customer ever actually paid for a subscription? */
async function hasPaidBefore(stripe: Stripe, customerId: string): Promise<boolean> {
  const subs = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 20 });
  if (subs.data.some((s) => s.status !== "incomplete" && s.status !== "incomplete_expired")) return true;
  const paid = await stripe.invoices.list({ customer: customerId, status: "paid", limit: 10 });
  return paid.data.some((i) => i.amount_paid > 0);
}

export async function checkEligibility(stripe: Stripe, companyId: string): Promise<Ineligible | null> {
  const company = await companyFacts(companyId);
  if (company.is_comped) return "COMPED";
  const own = await membershipFor(companyId);
  if (own && own.member_number !== null) return "ALREADY_MEMBER";
  if (company.stripe_subscription_id || company.subscription_status === "ACTIVE") return "HAS_SUBSCRIBED";
  if (company.stripe_customer_id && (await hasPaidBefore(stripe, company.stripe_customer_id))) return "HAS_SUBSCRIBED";
  const ein = einDigits(company.ein);
  if (ein) {
    const { rows } = await pool.query(
      `SELECT 1 FROM founding_memberships
        WHERE campaign_id = $1 AND ein_digits = $2 AND company_id <> $3 AND member_number IS NOT NULL
       UNION ALL
       SELECT 1 FROM companies
        WHERE id <> $3 AND regexp_replace(COALESCE(ein, ''), '[^0-9]', '', 'g') = $2
          AND stripe_subscription_id IS NOT NULL
       LIMIT 1`,
      [CAMPAIGN, ein, companyId],
    );
    if (rows.length) return "SAME_ORGANIZATION";
  }
  return null;
}

// ─── Releasing and confirming ────────────────────────────────────────────────

/** Frees a held spot. Callers must already know the payment page can't be paid. */
async function release(m: MembershipRow, actor: Actor, reason: string): Promise<boolean> {
  return transaction(async (db) => {
    await lockCampaign(db);
    const res = await db.query(
      `UPDATE founding_memberships
          SET status = 'RELEASED', reservation_expires_at = NULL, updated_at = NOW()
        WHERE id = $1 AND status = 'RESERVED' AND stripe_checkout_session_id IS NOT DISTINCT FROM $2`,
      [m.id, m.stripe_checkout_session_id],
    );
    if (!res.rowCount) return false;
    await audit(db, { companyId: m.company_id, membershipId: m.id, action: "RESERVATION_RELEASED", actor, details: { reason } });
    return true;
  });
}

const idOf = (v: string | { id: string } | null | undefined): string | null =>
  v == null ? null : typeof v === "string" ? v : v.id;

const fromUnix = (s: number | null | undefined): Date | null => (typeof s === "number" ? new Date(s * 1000) : null);

function periodEnd(sub: Stripe.Subscription): Date | null {
  const item = sub.items.data[0] as { current_period_end?: number } | undefined;
  return fromUnix(item?.current_period_end ?? sub.current_period_end);
}

function addMonths(date: Date, months: number): Date {
  const d = new Date(date);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}

/**
 * Gives a membership number for a paid checkout. Safe to call any number of times, from any
 * path. Returns false when the checkout isn't actually paid.
 */
export async function confirmFromSession(stripe: Stripe, sessionId: string, actor: Actor): Promise<boolean> {
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  const membershipId = session.metadata?.membershipId;
  if (!membershipId) return false;
  if (session.status !== "complete" || session.payment_status !== "paid" || !(session.amount_total! > 0)) return false;

  const { rows } = await pool.query(`SELECT * FROM founding_memberships WHERE id = $1`, [membershipId]);
  const m = rows[0] as MembershipRow | undefined;
  if (!m) return false;
  if (m.member_number !== null) return true;
  if (session.metadata?.companyId !== m.company_id || idOf(session.customer) !== m.stripe_customer_id) {
    console.error(`[founding] Checkout ${session.id} does not match membership ${m.id}; ignored.`);
    return false;
  }
  const subscriptionId = idOf(session.subscription);
  if (!subscriptionId) return false;
  const sub = await stripe.subscriptions.retrieve(subscriptionId, { expand: ["discounts"] });

  const paidAt = fromUnix(session.created) ?? new Date();
  const couponEnd = (sub.discounts ?? [])
    .map((d) => (typeof d === "string" ? null : fromUnix(d.end)))
    .find((d): d is Date => d !== null);
  const discountEnds = couponEnd ??
    (m.billing_interval === "year" ? periodEnd(sub) : null) ??
    addMonths(paidAt, FOUNDING.introMonths);

  const number = await transaction(async (db) => {
    const campaign = await lockCampaign(db);
    const current = (await db.query(`SELECT * FROM founding_memberships WHERE id = $1 FOR UPDATE`, [m.id])).rows[0] as MembershipRow;
    if (current.member_number !== null) return current.member_number;
    const { rows: c } = await db.query(
      `SELECT COUNT(*)::int AS taken, COALESCE(MAX(member_number), 0)::int AS highest
         FROM founding_memberships WHERE campaign_id = $1 AND member_number IS NOT NULL`,
      [CAMPAIGN],
    );
    if (c[0].taken >= campaign.capacity || c[0].highest >= campaign.capacity) {
      // Should be impossible: the spot was reserved. Never oversell; flag it for a person.
      await audit(db, { companyId: m.company_id, membershipId: m.id, action: "PAID_WITHOUT_SPOT", actor, details: { sessionId } });
      console.error(`[founding] Company ${m.company_id} paid founding price but no spot is left. Review by hand.`);
      return null;
    }
    const next = c[0].highest + 1;
    await db.query(
      `UPDATE founding_memberships
          SET status = 'ACTIVE', member_number = $2, stripe_subscription_id = $3,
              stripe_checkout_session_id = $4, reservation_expires_at = NULL,
              enrolled_at = NOW(), first_payment_at = $5, discount_ends_at = $6,
              current_period_end = $7, discount_granted_cents = $8, updated_at = NOW()
        WHERE id = $1`,
      [m.id, next, subscriptionId, session.id, paidAt, discountEnds, periodEnd(sub),
        session.total_details?.amount_discount ?? 0],
    );
    await audit(db, { companyId: m.company_id, membershipId: m.id, action: "PAYMENT_CONFIRMED", actor, details: { sessionId, amountPaidCents: session.amount_total } });
    await audit(db, { companyId: m.company_id, membershipId: m.id, action: "ENROLLED", actor, details: { memberNumber: next, plan: m.plan, interval: m.billing_interval, discountEndsAt: discountEnds.toISOString() } });
    return next;
  });
  if (number === null) return false;

  await queueEmail({
    key: `founding-enrolled:${m.id}`, companyId: m.company_id, kind: "FOUNDING_ENROLLED",
    data: { memberNumber: number, plan: m.plan, interval: m.billing_interval, discountEndsAt: discountEnds.toISOString() },
  });
  return true;
}

/**
 * Settles one held spot: confirms it if it was paid, frees it if the payment page is closed
 * and unpaid, and otherwise leaves it held. force closes a still-open page first.
 */
export async function reconcileReservation(stripe: Stripe, m: MembershipRow, actor: Actor, force = false): Promise<void> {
  if (m.status !== "RESERVED") return;
  const expired = !!m.reservation_expires_at && m.reservation_expires_at <= new Date();
  if (!m.stripe_checkout_session_id) {
    // No payment page was ever handed to the customer, so nothing can be paid.
    if (expired || force) await release(m, actor, "no checkout session");
    return;
  }
  let session = await stripe.checkout.sessions.retrieve(m.stripe_checkout_session_id);
  if (session.status === "open" && (expired || force)) {
    try {
      session = await stripe.checkout.sessions.expire(session.id);
    } catch {
      session = await stripe.checkout.sessions.retrieve(session.id); // it may have just been paid
    }
  }
  if (session.status === "expired") {
    await release(m, actor, force ? "cancelled" : "checkout expired");
  } else if (session.status === "complete") {
    if (session.payment_status === "paid") await confirmFromSession(stripe, session.id, actor);
    else {
      const subId = idOf(session.subscription);
      const sub = subId ? await stripe.subscriptions.retrieve(subId) : null;
      if (!sub || sub.status === "incomplete_expired" || sub.status === "canceled") {
        await release(m, actor, "payment failed");
      }
    }
  }
}

export async function sweepReservations(stripe: Stripe, options: { all?: boolean; force?: boolean; actor?: Actor } = {}): Promise<void> {
  const { rows } = await pool.query(
    `SELECT * FROM founding_memberships
      WHERE campaign_id = $1 AND status = 'RESERVED' ${options.all ? "" : "AND reservation_expires_at <= NOW()"}
      ORDER BY reservation_expires_at LIMIT 100`,
    [CAMPAIGN],
  );
  for (const m of rows as MembershipRow[]) {
    try {
      await reconcileReservation(stripe, m, options.actor ?? SYSTEM, options.force);
    } catch (err) {
      // Left held. Better a spot unavailable for a while than one sold twice.
      console.error(`[founding] Could not settle reservation ${m.id}:`, (err as Error).message);
    }
  }
}

// ─── Starting a checkout ─────────────────────────────────────────────────────

export class FoundingUnavailable extends Error {
  constructor(public reason: Ineligible | "IN_PROGRESS" | "NOT_CONFIGURED", message: string) {
    super(message);
  }
}
const unavailable = (reason: Ineligible) => new FoundingUnavailable(reason, INELIGIBLE_MESSAGE[reason]);

export interface CheckoutRequest {
  companyId: string;
  customerId: string;
  plan: PlanKey;
  interval: BillingInterval;
  actorId: string;
  successUrl: string;
  cancelUrl: string;
  attribution: Record<string, unknown> | null;
  source: string | null;
}

export async function startFoundingCheckout(stripe: Stripe, req: CheckoutRequest, retried = false): Promise<string> {
  const price = await catalogPrice(stripe, req.plan, req.interval);
  if (!price) throw new FoundingUnavailable("NOT_CONFIGURED", "That plan is being updated. Please try again shortly.");

  await sweepReservations(stripe);
  const ineligible = await checkEligibility(stripe, req.companyId);
  if (ineligible) throw unavailable(ineligible);
  const company = await companyFacts(req.companyId);
  const ein = einDigits(company.ein);
  const actor: Actor = { type: "ORG_ADMIN", id: req.actorId };
  const expiresAt = Math.ceil(Date.now() / 1000) + FOUNDING.reservationMinutes * 60;
  const plan = PLANS[req.plan];

  const held = await transaction(async (db) => {
    const campaign = await lockCampaign(db);
    if (campaign.status !== "ACTIVE") throw unavailable("PROGRAM_NOT_OPEN");
    const existing = (await db.query(
      `SELECT * FROM founding_memberships WHERE campaign_id = $1 AND company_id = $2 FOR UPDATE`,
      [CAMPAIGN, req.companyId],
    )).rows[0] as MembershipRow | undefined;
    if (existing && existing.member_number !== null) throw unavailable("ALREADY_MEMBER");
    if (existing?.status === "RESERVED") return { existing };

    if (ein) {
      const { rows } = await db.query(
        `SELECT 1 FROM founding_memberships
          WHERE campaign_id = $1 AND ein_digits = $2 AND company_id <> $3 AND status <> 'RELEASED' LIMIT 1`,
        [CAMPAIGN, ein, req.companyId],
      );
      if (rows.length) throw unavailable("SAME_ORGANIZATION");
    }
    const { rows: c } = await db.query(
      `SELECT COUNT(*)::int AS taken FROM founding_memberships
        WHERE campaign_id = $1 AND (member_number IS NOT NULL OR status = 'RESERVED')`,
      [CAMPAIGN],
    );
    if (c[0].taken >= campaign.capacity) throw unavailable("FULL");

    const saved = (await db.query(
      `INSERT INTO founding_memberships
         (campaign_id, company_id, status, plan, billing_interval, standard_price_cents, founding_price_cents,
          ein_digits, stripe_customer_id, reservation_expires_at, attribution, acquisition_source)
       VALUES ($1,$2,'RESERVED',$3,$4,$5,$6,$7,$8,to_timestamp($9),$10,$11)
       ON CONFLICT (campaign_id, company_id) DO UPDATE SET
         status = 'RESERVED', plan = EXCLUDED.plan, billing_interval = EXCLUDED.billing_interval,
         standard_price_cents = EXCLUDED.standard_price_cents, founding_price_cents = EXCLUDED.founding_price_cents,
         ein_digits = EXCLUDED.ein_digits, stripe_customer_id = EXCLUDED.stripe_customer_id,
         stripe_checkout_session_id = NULL, reservation_expires_at = EXCLUDED.reservation_expires_at,
         attribution = EXCLUDED.attribution, acquisition_source = EXCLUDED.acquisition_source, updated_at = NOW()
       RETURNING *`,
      [CAMPAIGN, req.companyId, req.plan, req.interval, plan.standard[req.interval], plan.founding[req.interval],
        ein, req.customerId, expiresAt, req.attribution ? JSON.stringify(req.attribution) : null, req.source],
    )).rows[0] as MembershipRow;
    await audit(db, { companyId: req.companyId, membershipId: saved.id, action: "RESERVED", actor, details: { plan: req.plan, interval: req.interval } });
    return { reserved: saved };
  });

  if (held.existing) {
    const prior = held.existing;
    if (prior.stripe_checkout_session_id) {
      const open = await stripe.checkout.sessions.retrieve(prior.stripe_checkout_session_id);
      if (open.status === "open" && open.url && prior.plan === req.plan && prior.billing_interval === req.interval &&
          prior.reservation_expires_at! > new Date()) {
        return open.url; // the same choice again: send them back to the same page
      }
    } else if (Date.now() - prior.updated_at.getTime() < 60_000) {
      throw new FoundingUnavailable("IN_PROGRESS", "Checkout is already opening. Give it a moment.");
    }
    await reconcileReservation(stripe, prior, actor, true);
    if (retried) throw new FoundingUnavailable("IN_PROGRESS", "An earlier checkout is still being processed.");
    return startFoundingCheckout(stripe, req, true);
  }

  const m = held.reserved!;
  try {
    const metadata = { membershipId: m.id, companyId: req.companyId, campaign: CAMPAIGN };
    const session = await stripe.checkout.sessions.create({
      customer: req.customerId,
      mode: "subscription",
      payment_method_types: ["card"],
      line_items: [{ price: price.priceId, quantity: 1 }],
      discounts: [{ coupon: couponId(req.plan, req.interval) }],
      expires_at: expiresAt,
      metadata,
      subscription_data: { metadata },
      custom_text: { submit: { message: `Founding 50 pricing: ${introDisclosure(req.plan, req.interval)}` } },
      success_url: req.successUrl,
      cancel_url: req.cancelUrl,
    });
    await pool.query(
      `UPDATE founding_memberships SET stripe_checkout_session_id = $2, updated_at = NOW() WHERE id = $1`,
      [m.id, session.id],
    );
    return session.url!;
  } catch (err) {
    await release(m, SYSTEM, "checkout could not be created");
    throw err;
  }
}

// ─── Keeping confirmed memberships current ───────────────────────────────────

export async function syncMembership(stripe: Stripe, membershipId: string, actor: Actor): Promise<void> {
  const { rows } = await pool.query(`SELECT * FROM founding_memberships WHERE id = $1`, [membershipId]);
  const m = rows[0] as MembershipRow | undefined;
  if (!m || m.member_number === null || !m.stripe_subscription_id) return;

  const sub = await stripe.subscriptions.retrieve(m.stripe_subscription_id);
  const invoices = await stripe.invoices.list({ subscription: sub.id, status: "paid", limit: 100 });
  const granted = invoices.data.reduce(
    (sum, i) => sum + (i.total_discount_amounts ?? []).reduce((s, d) => s + d.amount, 0), 0,
  );
  const introOver = !!m.discount_ends_at && m.discount_ends_at <= new Date();
  const status: MembershipRow["status"] =
    m.status === "REFUNDED" ? "REFUNDED"
    : sub.status === "canceled" || sub.status === "incomplete_expired" ? "CANCELLED"
    : sub.status === "past_due" || sub.status === "unpaid" ? "PAST_DUE"
    : introOver ? "COMPLETED"
    : "ACTIVE";

  await transaction(async (db) => {
    const before = (await db.query(`SELECT status, cancel_at_period_end FROM founding_memberships WHERE id = $1 FOR UPDATE`, [m.id])).rows[0];
    await db.query(
      `UPDATE founding_memberships
          SET status = $2, cancel_at_period_end = $3, current_period_end = $4,
              cancelled_at = CASE WHEN $2 = 'CANCELLED' THEN COALESCE(cancelled_at, $5, NOW()) ELSE cancelled_at END,
              discount_granted_cents = GREATEST(discount_granted_cents, $6), updated_at = NOW()
        WHERE id = $1`,
      [m.id, status, sub.cancel_at_period_end === true, periodEnd(sub), fromUnix(sub.canceled_at), granted],
    );
    const log = (action: string, details?: Record<string, unknown>) =>
      audit(db, { companyId: m.company_id, membershipId: m.id, action, actor, details });
    if (!before.cancel_at_period_end && sub.cancel_at_period_end) await log("CANCELLATION_SCHEDULED");
    if (before.cancel_at_period_end && !sub.cancel_at_period_end && status !== "CANCELLED") await log("CANCELLATION_REVERSED");
    if (before.status !== status) {
      if (status === "CANCELLED") await log("CANCELLED");
      else if (status === "PAST_DUE") await log("PAYMENT_FAILED");
      else if (status === "COMPLETED") await log("DISCOUNT_EXPIRED");
      else if (before.status === "PAST_DUE" && status === "ACTIVE") await log("PAYMENT_RECOVERED");
    }
  });

  if (introOver && status === "COMPLETED") {
    const renewal = invoices.data.find(
      (i) => i.created * 1000 >= m.discount_ends_at!.getTime() - 86_400_000 && i.amount_paid >= m.standard_price_cents,
    );
    if (renewal) {
      await queueEmail({
        key: `standard-renewal:${m.id}`, companyId: m.company_id, kind: "STANDARD_RENEWAL",
        data: { plan: m.plan, interval: m.billing_interval, amountCents: renewal.amount_paid },
      });
    }
  }
}

/** A refund of the first payment is recorded on the membership. The spot stays used. */
export async function recordRefund(
  customerId: string,
  refund: { fullyRefunded: boolean; firstPayment: boolean; amountCents: number; chargeId: string },
): Promise<void> {
  const { rows } = await pool.query(
    `SELECT * FROM founding_memberships WHERE campaign_id = $1 AND stripe_customer_id = $2 AND member_number IS NOT NULL`,
    [CAMPAIGN, customerId],
  );
  const m = rows[0] as MembershipRow | undefined;
  if (!m) return;
  await transaction(async (db) => {
    const seen = await db.query(
      `SELECT 1 FROM founding_audit_log WHERE membership_id = $1 AND action = 'REFUND' AND details->>'chargeId' = $2
        AND (details->>'amountCents')::int = $3 LIMIT 1`,
      [m.id, refund.chargeId, refund.amountCents],
    );
    if (seen.rows.length) return;
    await audit(db, { companyId: m.company_id, membershipId: m.id, action: "REFUND", actor: { type: "STRIPE" }, details: refund });
    if (refund.fullyRefunded && refund.firstPayment) {
      await db.query(`UPDATE founding_memberships SET status = 'REFUNDED', updated_at = NOW() WHERE id = $1`, [m.id]);
    }
  });
}

// ─── Administration ──────────────────────────────────────────────────────────

export class CampaignChangeRefused extends Error {}

/** Activate, pause or close. Closing is permanent. Never touches existing memberships. */
export async function setCampaignStatus(stripe: Stripe, to: Exclude<CampaignStatus, "DRAFT">, actor: Actor): Promise<void> {
  await transaction(async (db) => {
    const campaign = await lockCampaign(db);
    if (campaign.status === to) return;
    if (campaign.status === "CLOSED") throw new CampaignChangeRefused("The program has been closed and can't be reopened.");
    if (campaign.status === "DRAFT" && to === "PAUSED") throw new CampaignChangeRefused("The program hasn't been activated yet.");
    await db.query(
      `UPDATE founding_campaigns
          SET status = $2, updated_at = NOW(),
              activated_at = CASE WHEN $2 = 'ACTIVE' THEN COALESCE(activated_at, NOW()) ELSE activated_at END,
              closed_at = CASE WHEN $2 = 'CLOSED' THEN NOW() ELSE closed_at END
        WHERE id = $1`,
      [CAMPAIGN, to],
    );
    const action = to === "ACTIVE" ? "CAMPAIGN_ACTIVATED" : to === "PAUSED" ? "CAMPAIGN_PAUSED" : "CAMPAIGN_CLOSED";
    await audit(db, { action, actor, details: { from: campaign.status } });
  });
  // Stop payment pages that are already open. A payment that beat us to it is still honored.
  if (to !== "ACTIVE") await sweepReservations(stripe, { all: true, force: true, actor });
}
