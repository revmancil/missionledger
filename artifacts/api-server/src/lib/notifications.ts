/**
 * Email outbox. An email is written down under a unique key before it is sent, so a repeated
 * webhook, a retry or two servers can't send it twice.
 */
import { createHmac } from "node:crypto";
import jwt from "jsonwebtoken";
import { pool } from "@workspace/db";
import { FOUNDING, TRIAL_DAYS } from "@workspace/pricing";
import { renderEmail, type EmailKind, type EmailContext } from "./emailTemplates";
import { isEmailConfigured, sendEmail } from "./email";
import { getPublicSiteUrl } from "./frontendUrl";

const MARKETING: ReadonlySet<EmailKind> = new Set<EmailKind>(["CAMPAIGN_CLOSED"]);
const MAX_ATTEMPTS = 5;

export async function queueEmail(email: {
  key: string;
  companyId: string;
  kind: EmailKind;
  data?: Record<string, unknown>;
}): Promise<boolean> {
  const { rowCount } = await pool.query(
    `INSERT INTO email_outbox (dedupe_key, company_id, kind, data) VALUES ($1,$2,$3,$4)
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [email.key, email.companyId, email.kind, JSON.stringify(email.data ?? {})],
  );
  return !!rowCount;
}

/** The organization's primary administrators; failing that, any active administrator. */
async function recipients(companyId: string): Promise<string[]> {
  const { rows } = await pool.query(
    `SELECT u.email, ou.is_primary FROM organization_users ou JOIN users u ON u.id = ou.user_id
      WHERE ou.company_id = $1 AND ou.is_active AND u.is_active AND NOT u.is_platform_admin
        AND (ou.is_primary OR ou.role IN ('ADMIN','MASTER_ADMIN'))
      ORDER BY ou.is_primary DESC`,
    [companyId],
  );
  const primary = rows.filter((r) => r.is_primary);
  return [...new Set((primary.length ? primary : rows).map((r) => String(r.email)))];
}

// A separate key, so an unsubscribe link can never be mistaken for a sign-in token.
const unsubscribeKey = () => createHmac("sha256", process.env.JWT_SECRET ?? "").update("unsubscribe").digest("hex");

export function unsubscribeToken(companyId: string): string {
  return jwt.sign({ companyId }, unsubscribeKey(), { expiresIn: "365d" });
}

export function readUnsubscribeToken(token: string): string | null {
  try {
    return (jwt.verify(token, unsubscribeKey()) as { companyId?: string }).companyId ?? null;
  } catch {
    return null;
  }
}

type Send = (to: string, subject: string, html: string) => Promise<void>;

/** Sends what is waiting. Without an email provider the messages stay queued. */
export async function deliverQueuedEmails(send: Send = sendEmail, configured = isEmailConfigured()): Promise<number> {
  // A reminder that is a week late would only confuse.
  await pool.query(
    `UPDATE email_outbox SET status = 'SKIPPED', last_error = 'expired'
      WHERE status IN ('QUEUED','FAILED') AND created_at < NOW() - INTERVAL '7 days'`,
  );
  if (!configured) return 0;

  // Claiming and marking are one statement, so two workers never take the same message.
  const { rows } = await pool.query(
    `UPDATE email_outbox SET status = 'SENDING', claimed_at = NOW(), attempts = attempts + 1
      WHERE id IN (
        SELECT id FROM email_outbox
         WHERE attempts < $1 AND (status = 'QUEUED'
            OR (status = 'FAILED' AND claimed_at < NOW() - INTERVAL '15 minutes'))
         ORDER BY id LIMIT 50 FOR UPDATE SKIP LOCKED)
      RETURNING id, company_id, kind, data`,
    [MAX_ATTEMPTS],
  );

  let sent = 0;
  for (const row of rows) {
    try {
      const { rows: c } = await pool.query(`SELECT name, marketing_opt_out FROM companies WHERE id = $1`, [row.company_id]);
      const marketing = MARKETING.has(row.kind);
      const to = c[0] ? await recipients(row.company_id) : [];
      if (!to.length || (marketing && c[0].marketing_opt_out)) {
        await pool.query(`UPDATE email_outbox SET status = 'SKIPPED' WHERE id = $1`, [row.id]);
        continue;
      }
      const siteUrl = getPublicSiteUrl();
      const context: EmailContext = { orgName: c[0].name, siteUrl };
      if (marketing) {
        context.postalAddress = process.env.MARKETING_POSTAL_ADDRESS;
        context.unsubscribeUrl = `${siteUrl}/api/marketing/unsubscribe?token=${unsubscribeToken(row.company_id)}`;
      }
      const email = renderEmail(row.kind, row.data, context);
      for (const address of to) await send(address, email.subject, email.html);
      await pool.query(`UPDATE email_outbox SET status = 'SENT', sent_at = NOW(), last_error = NULL WHERE id = $1`, [row.id]);
      sent++;
    } catch (err) {
      await pool.query(`UPDATE email_outbox SET status = 'FAILED', last_error = $2 WHERE id = $1`,
        [row.id, String((err as Error).message).slice(0, 300)]);
    }
  }
  return sent;
}

/** For request handlers: send without making the person wait, and never fail their request. */
export function deliverSoon(): void {
  setImmediate(() => {
    deliverQueuedEmails().catch((err) => console.error("[email] delivery failed:", (err as Error).message));
  });
}

/** Queues the reminders that have come due. Safe to run as often as you like. */
export async function queueDueReminders(): Promise<void> {
  // Trial: three days or less to go.
  const { rows: trials } = await pool.query(
    `SELECT id, created_at + make_interval(days => $1) AS ends_at FROM companies
      WHERE subscription_status = 'TRIAL' AND NOT is_comped AND is_active
        AND created_at + make_interval(days => $1) > NOW()
        AND created_at + make_interval(days => $1) <= NOW() + INTERVAL '3 days'`,
    [TRIAL_DAYS],
  );
  for (const t of trials) {
    await queueEmail({ key: `trial-ending:${t.id}`, companyId: t.id, kind: "TRIAL_ENDING", data: { endsAt: t.ends_at } });
  }

  // Founding discount: 60, 30 and 7 days out. Only the nearest one is sent if several are due.
  const { rows: ending } = await pool.query(
    `SELECT id, company_id, plan, billing_interval, discount_ends_at,
            CEIL(EXTRACT(EPOCH FROM (discount_ends_at - NOW())) / 86400)::int AS days
       FROM founding_memberships
      WHERE campaign_id = $1 AND status IN ('ACTIVE','PAST_DUE') AND NOT cancel_at_period_end
        AND discount_ends_at > NOW() AND discount_ends_at <= NOW() + INTERVAL '60 days'`,
    [FOUNDING.campaignId],
  );
  for (const m of ending) {
    const stage = m.days <= 7 ? 7 : m.days <= 30 ? 30 : 60;
    await queueEmail({
      key: `discount-ending-${stage}:${m.id}`, companyId: m.company_id, kind: "DISCOUNT_ENDING",
      data: { days: m.days, plan: m.plan, interval: m.billing_interval, endsAt: m.discount_ends_at },
    });
  }
}

/**
 * The closure announcement is marketing, so it goes only when a platform admin asks, to
 * trial organizations that have not unsubscribed and never became members.
 */
export async function queueClosureNotices(): Promise<number> {
  const { rows } = await pool.query(
    `SELECT c.id FROM companies c
      WHERE c.subscription_status = 'TRIAL' AND c.is_active AND NOT c.is_comped AND NOT c.marketing_opt_out
        AND c.created_at > NOW() - INTERVAL '90 days'
        AND NOT EXISTS (SELECT 1 FROM founding_memberships m WHERE m.company_id = c.id AND m.member_number IS NOT NULL)`,
  );
  let queued = 0;
  for (const c of rows) {
    if (await queueEmail({ key: `campaign-closed:${c.id}`, companyId: c.id, kind: "CAMPAIGN_CLOSED" })) queued++;
  }
  return queued;
}
