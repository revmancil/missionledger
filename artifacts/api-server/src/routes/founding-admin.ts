/**
 * Founding 50 management for platform administrators. Mounted inside the platform admin
 * router, which already requires a signed-in platform admin.
 *
 * Nothing here can add a member or change capacity: a spot exists only for a verified payment.
 */
import { Router } from "express";
import { pool } from "@workspace/db";
import { FOUNDING } from "@workspace/pricing";
import { getUncachableStripeClient } from "../lib/stripeClient";
import { foundingPreflight } from "../lib/stripeCatalog";
import { CampaignChangeRefused, availability, audit, setCampaignStatus, sweepReservations } from "../lib/founding";
import { runBillingJobs } from "../lib/billingJobs";
import { queueClosureNotices, deliverSoon } from "../lib/notifications";
import { webhookSecret } from "../lib/billingEvents";
import { csvRow } from "../lib/csv";

const router = Router();
const CAMPAIGN = FOUNDING.campaignId;
const actorOf = (req: any) => ({ type: "PLATFORM_ADMIN" as const, id: req.user.id as string });

const fail = (res: any, what: string, err: any) => {
  console.error(`${what}:`, err.message);
  res.status(500).json({ error: `${what} failed.` });
};

// One row per membership with the organization's name and type, and what it pays each month.
const MEMBERS = `
  SELECT m.*, c.name AS organization_name, c.organization_type, c.company_code,
         c.subscription_status,
         (m.member_number IS NOT NULL AND m.status IN ('ACTIVE','PAST_DUE','COMPLETED')) AS billing,
         (CASE WHEN m.status = 'COMPLETED' OR (m.discount_ends_at IS NOT NULL AND m.discount_ends_at <= NOW())
               THEN m.standard_price_cents ELSE m.founding_price_cents END)::numeric
           / (CASE m.billing_interval WHEN 'year' THEN 12 ELSE 1 END) AS monthly_cents,
         m.standard_price_cents::numeric / (CASE m.billing_interval WHEN 'year' THEN 12 ELSE 1 END) AS standard_monthly_cents
    FROM founding_memberships m
    LEFT JOIN companies c ON c.id = m.company_id
   WHERE m.campaign_id = $1`;

const group = (key: string) => `
  SELECT ${key} AS label, COUNT(*) FILTER (WHERE member_number IS NOT NULL)::int AS members,
         COALESCE(SUM(monthly_cents) FILTER (WHERE billing), 0)::float8 AS mrr_cents
    FROM (${MEMBERS}) x WHERE member_number IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1`;

router.get("/summary", async (_req, res) => {
  try {
    const q = (sql: string) => pool.query(sql, [CAMPAIGN]).then((r) => r.rows);
    const [now, totals, byPlan, byOrgType, bySource, expiring, problems, emails] = await Promise.all([
      availability(),
      q(`SELECT COALESCE(SUM(monthly_cents) FILTER (WHERE billing), 0)::float8 AS mrr_cents,
                COALESCE(SUM(standard_monthly_cents) FILTER (WHERE billing), 0)::float8 AS standard_mrr_cents,
                COALESCE(SUM(discount_granted_cents), 0)::int AS discounts_cents,
                COUNT(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled,
                COUNT(*) FILTER (WHERE cancel_at_period_end AND status <> 'CANCELLED')::int AS cancelling,
                COUNT(*) FILTER (WHERE status = 'PAST_DUE')::int AS past_due,
                COUNT(*) FILTER (WHERE status = 'REFUNDED')::int AS refunded
           FROM (${MEMBERS}) x`),
      q(group("plan")),
      q(group("organization_type::text")),
      q(group("COALESCE(acquisition_source, 'direct or unknown')")),
      q(`SELECT organization_name, member_number, plan, billing_interval, discount_ends_at
           FROM (${MEMBERS}) x
          WHERE billing AND discount_ends_at > NOW() AND discount_ends_at <= NOW() + INTERVAL '90 days'
          ORDER BY discount_ends_at`),
      q(`SELECT organization_name, member_number, status, cancel_at_period_end, cancelled_at, last_payment_failed_at
           FROM (${MEMBERS}) x
          WHERE status IN ('CANCELLED','PAST_DUE','REFUNDED') OR cancel_at_period_end OR last_payment_failed_at IS NOT NULL
          ORDER BY updated_at DESC LIMIT 100`),
      pool.query(`SELECT status, COUNT(*)::int AS n FROM email_outbox GROUP BY 1`).then((r) => r.rows),
    ]);
    const t = totals[0];
    res.json({
      campaign: now,
      revenue: {
        mrrCents: Math.round(t.mrr_cents),
        arrCents: Math.round(t.mrr_cents * 12),
        standardMrrCents: Math.round(t.standard_mrr_cents),
        discountsGrantedCents: t.discounts_cents,
      },
      cancellations: { cancelled: t.cancelled, cancelling: t.cancelling, pastDue: t.past_due, refunded: t.refunded },
      byPlan, byOrgType, bySource, expiring, problems, emails,
      webhookConfigured: !!webhookSecret(),
    });
  } catch (err) {
    fail(res, "Loading the Founding 50 summary", err);
  }
});

router.get("/preflight", async (_req, res) => {
  try {
    res.json({ problems: await foundingPreflight(await getUncachableStripeClient()) });
  } catch (err: any) {
    res.json({ problems: [`Stripe could not be checked: ${err.message}`] });
  }
});

/** Search by organization name or code; filter by status and plan. */
function filtered(query: any) {
  const params: unknown[] = [CAMPAIGN];
  let where = "TRUE";
  const add = (value: unknown, clause: (n: number) => string) => {
    params.push(value);
    where += ` AND ${clause(params.length)}`;
  };
  const search = String(query.search ?? "").trim().slice(0, 100);
  if (search) add(`%${search.replace(/[\\%_]/g, "\\$&")}%`, (n) => `(organization_name ILIKE $${n} OR company_code ILIKE $${n})`);
  if (query.status) add(String(query.status), (n) => `status = $${n}`);
  if (query.plan) add(String(query.plan), (n) => `plan = $${n}`);
  return { sql: `SELECT * FROM (${MEMBERS}) x WHERE ${where} ORDER BY member_number NULLS LAST, created_at DESC LIMIT 1000`, params };
}

router.get("/enrollments", async (req, res) => {
  try {
    const { sql, params } = filtered(req.query);
    const { rows } = await pool.query(sql, params);
    res.json({
      enrollments: rows.map((r) => ({
        id: r.id, companyId: r.company_id, organization: r.organization_name, companyCode: r.company_code,
        organizationType: r.organization_type, memberNumber: r.member_number, status: r.status, plan: r.plan,
        interval: r.billing_interval, standardPriceCents: r.standard_price_cents, foundingPriceCents: r.founding_price_cents,
        enrolledAt: r.enrolled_at, firstPaymentAt: r.first_payment_at, discountEndsAt: r.discount_ends_at,
        reservationExpiresAt: r.reservation_expires_at, cancelAtPeriodEnd: r.cancel_at_period_end,
        source: r.acquisition_source, stripeSubscriptionId: r.stripe_subscription_id,
        stripeCheckoutSessionId: r.stripe_checkout_session_id, createdAt: r.created_at, updatedAt: r.updated_at,
      })),
    });
  } catch (err) {
    fail(res, "Loading enrollments", err);
  }
});

router.get("/export.csv", async (req: any, res) => {
  try {
    const { sql, params } = filtered(req.query);
    const { rows } = await pool.query(sql, params);
    const columns = [
      ["Member #", "member_number"], ["Organization", "organization_name"], ["Company code", "company_code"],
      ["Type", "organization_type"], ["Status", "status"], ["Plan", "plan"], ["Interval", "billing_interval"],
      ["Standard price", "standard_price_cents"], ["Founding price", "founding_price_cents"],
      ["Enrolled", "enrolled_at"], ["First payment", "first_payment_at"], ["Discount ends", "discount_ends_at"],
      ["Source", "acquisition_source"], ["Stripe subscription", "stripe_subscription_id"],
      ["Stripe checkout", "stripe_checkout_session_id"],
    ] as const;
    const cell = (key: string, v: unknown) =>
      v instanceof Date ? v.toISOString() : key.endsWith("_cents") ? Number(v) / 100 : v;
    const csv = [
      csvRow(columns.map(([label]) => label)),
      ...rows.map((r) => csvRow(columns.map(([, key]) => cell(key, r[key])))),
    ].join("\r\n");
    await audit(pool, { action: "DATA_EXPORTED", actor: actorOf(req), details: { rows: rows.length } });
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="founding50-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send("﻿" + csv);
  } catch (err) {
    fail(res, "Exporting", err);
  }
});

router.get("/audit", async (req, res) => {
  try {
    const companyId = req.query.companyId ? String(req.query.companyId) : null;
    const { rows } = await pool.query(
      `SELECT a.id, a.action, a.actor_type, a.actor_id, a.details, a.created_at, a.company_id, c.name AS organization_name
         FROM founding_audit_log a LEFT JOIN companies c ON c.id = a.company_id
        WHERE a.campaign_id = $1 AND ($2::text IS NULL OR a.company_id = $2)
        ORDER BY a.id DESC LIMIT 500`,
      [CAMPAIGN, companyId],
    );
    res.json({ entries: rows });
  } catch (err) {
    fail(res, "Loading the audit history", err);
  }
});

/** What was actually recorded. A null means it isn't being measured, not that it is zero. */
router.get("/funnel", async (_req, res) => {
  try {
    const one = async (sql: string) => (await pool.query(sql)).rows[0].n as number;
    const paid = `c.stripe_subscription_id IS NOT NULL AND c.subscription_status = 'ACTIVE'`;
    const [visitors, allVisitors, registrations, paying, attributedPaying] = await Promise.all([
      one(`SELECT COUNT(DISTINCT visitor_id)::int AS n FROM marketing_visits WHERE page = 'founding50'`),
      one(`SELECT COUNT(DISTINCT visitor_id)::int AS n FROM marketing_visits`),
      one(`SELECT COUNT(*)::int AS n FROM org_attribution`),
      one(`SELECT COUNT(*)::int AS n FROM companies c WHERE ${paid}`),
      one(`SELECT COUNT(*)::int AS n FROM org_attribution a JOIN companies c ON c.id = a.company_id WHERE ${paid}`),
    ]);
    const checkouts = webhookSecret()
      ? await one(`SELECT COUNT(*)::int AS n FROM stripe_webhook_events WHERE type = 'checkout.session.completed' AND processed_at IS NOT NULL`)
      : null;
    const bySource = (await pool.query(
      `SELECT COALESCE(acquisition_source, 'direct or unknown') AS source, COUNT(*)::int AS members,
              COALESCE(SUM(monthly_cents) FILTER (WHERE billing), 0)::float8 AS mrr_cents
         FROM (${MEMBERS}) x WHERE member_number IS NOT NULL GROUP BY 1 ORDER BY 3 DESC`,
      [CAMPAIGN],
    )).rows;
    res.json({
      landingPageVisitors: visitors,
      marketingVisitors: allVisitors,
      trialRegistrations: registrations,
      completedCheckouts: checkouts,
      payingOrganizations: paying,
      trialToPaidRate: registrations ? attributedPaying / registrations : null,
      revenueBySource: bySource,
      notes: [
        "Visitors are browsers that loaded a page, excluding those asking not to be tracked.",
        "Registrations and conversion count only signups since tracking began.",
        "Revenue by source covers founding memberships only.",
      ],
    });
  } catch (err) {
    fail(res, "Loading the marketing report", err);
  }
});

router.get("/leads", async (_req, res) => {
  try {
    const { rows } = await pool.query(`SELECT * FROM sales_leads ORDER BY id DESC LIMIT 200`);
    res.json({ leads: rows });
  } catch (err) {
    fail(res, "Loading demo requests", err);
  }
});

router.post("/status", async (req: any, res) => {
  try {
    const status = req.body?.status;
    if (status !== "ACTIVE" && status !== "PAUSED" && status !== "CLOSED") {
      return void res.status(400).json({ error: "Status must be ACTIVE, PAUSED or CLOSED." });
    }
    const stripe = await getUncachableStripeClient();
    if (status === "ACTIVE") {
      const problems = await foundingPreflight(stripe);
      if (problems.length) return void res.status(409).json({ error: "Stripe isn't ready for the program.", problems });
    }
    await setCampaignStatus(stripe, status, actorOf(req));
    res.json({ campaign: await availability() });
  } catch (err: any) {
    if (err instanceof CampaignChangeRefused) return void res.status(409).json({ error: err.message });
    fail(res, "Changing the program status", err);
  }
});

/** Settle abandoned checkouts and refresh memberships from Stripe now. */
router.post("/reconcile", async (req: any, res) => {
  try {
    await sweepReservations(await getUncachableStripeClient(), { actor: actorOf(req) });
    await runBillingJobs(true);
    res.json({ campaign: await availability() });
  } catch (err) {
    fail(res, "Reconciling", err);
  }
});

router.post("/closure-notice", async (req: any, res) => {
  try {
    if ((await availability()).status !== "CLOSED") {
      return void res.status(409).json({ error: "Close the program before announcing that it has closed." });
    }
    if (!process.env.MARKETING_POSTAL_ADDRESS) {
      return void res.status(409).json({ error: "Set MARKETING_POSTAL_ADDRESS first. Announcement emails must carry a mailing address." });
    }
    const queued = await queueClosureNotices();
    await audit(pool, { action: "CLOSURE_NOTICE_QUEUED", actor: actorOf(req), details: { queued } });
    deliverSoon();
    res.json({ queued });
  } catch (err) {
    fail(res, "Sending the announcement", err);
  }
});

export default router;
