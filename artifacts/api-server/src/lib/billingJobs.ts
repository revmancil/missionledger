/**
 * Work that no request triggers: settling abandoned checkouts, catching up with Stripe in
 * case a webhook was missed, and sending reminders. Runs inside the API process.
 */
import { pool } from "@workspace/db";
import { FOUNDING } from "@workspace/pricing";
import { getUncachableStripeClient } from "./stripeClient";
import { SYSTEM, sweepReservations, syncMembership } from "./founding";
import { deliverQueuedEmails, queueDueReminders } from "./notifications";

const SWEEP_MS = 5 * 60 * 1000;
const FULL_EVERY = 12; // once an hour

export async function runBillingJobs(full: boolean): Promise<void> {
  // Two instances (during a deploy, say) must not run the jobs at the same time.
  const client = await pool.connect();
  try {
    const { rows } = await client.query(`SELECT pg_try_advisory_lock(hashtext('missionledger-billing-jobs')) AS ok`);
    if (!rows[0].ok) return;
    try {
      const stripe = await getUncachableStripeClient().catch(() => null);
      if (stripe) {
        await sweepReservations(stripe);
        if (full) {
          const members = await pool.query(
            `SELECT id FROM founding_memberships
              WHERE campaign_id = $1 AND status IN ('ACTIVE','PAST_DUE','COMPLETED') AND stripe_subscription_id IS NOT NULL`,
            [FOUNDING.campaignId],
          );
          for (const m of members.rows) {
            await syncMembership(stripe, m.id, SYSTEM).catch((err) =>
              console.error(`[billing jobs] Could not sync membership ${m.id}:`, (err as Error).message));
          }
        }
      }
      if (full) await queueDueReminders();
      await deliverQueuedEmails();
    } finally {
      await client.query(`SELECT pg_advisory_unlock(hashtext('missionledger-billing-jobs'))`);
    }
  } finally {
    client.release();
  }
}

export function startBillingJobs(): void {
  let tick = 0;
  const run = () =>
    runBillingJobs(tick++ % FULL_EVERY === 0).catch((err) => console.error("[billing jobs]", (err as Error).message));
  setTimeout(run, 60_000).unref();
  setInterval(run, SWEEP_MS).unref();
}
