/**
 * What MissionLedger does when Stripe says something happened. Each event id is handled
 * once; a failed one is left unprocessed so Stripe's retry runs it again.
 */
import type Stripe from "stripe";
import { pool } from "@workspace/db";
import { getUncachableStripeClient } from "./stripeClient";
import { checkSubscriptionNow } from "./subscriptionSync";
import { forgetCachedPlan } from "./entitlements";
import { confirmFromSession, recordRefund, reconcileReservation, syncMembership, type MembershipRow } from "./founding";
import { queueEmail, deliverSoon } from "./notifications";

const idOf = (v: unknown): string | null =>
  typeof v === "string" ? v : v && typeof v === "object" && "id" in v ? String((v as { id: unknown }).id) : null;

/** The organization is found from our own record of its Stripe customer, not from the event. */
async function companyForCustomer(customerId: string | null): Promise<string | null> {
  if (!customerId) return null;
  const { rows } = await pool.query(`SELECT id FROM companies WHERE stripe_customer_id = $1 LIMIT 1`, [customerId]);
  return rows[0]?.id ?? null;
}

async function membershipIdBy(column: "stripe_subscription_id" | "stripe_checkout_session_id", value: string): Promise<MembershipRow | null> {
  const { rows } = await pool.query(`SELECT * FROM founding_memberships WHERE ${column} = $1`, [value]);
  return rows[0] ?? null;
}

const ACTOR = { type: "STRIPE" as const };

async function apply(stripe: Stripe, event: Stripe.Event): Promise<void> {
  const object = event.data.object as any;
  const customerId = idOf(object.customer);
  const companyId = await companyForCustomer(customerId);
  if (customerId) forgetCachedPlan(customerId);

  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      if (object.mode !== "subscription") return;
      if (object.metadata?.membershipId) await confirmFromSession(stripe, object.id, ACTOR);
      if (companyId && object.payment_status === "paid") {
        await checkSubscriptionNow(companyId);
        await queueEmail({
          key: `subscribed:${idOf(object.subscription)}`, companyId, kind: "PAYMENT_CONFIRMED",
          data: { amountCents: object.amount_total },
        });
      }
      return;
    }
    case "checkout.session.expired": {
      const held = await membershipIdBy("stripe_checkout_session_id", object.id);
      if (held) await reconcileReservation(stripe, held, ACTOR);
      return;
    }
    case "invoice.paid":
    case "invoice.payment_failed": {
      const subscriptionId = idOf(object.subscription ?? object.parent?.subscription_details?.subscription);
      const member = subscriptionId ? await membershipIdBy("stripe_subscription_id", subscriptionId) : null;
      if (member) {
        if (event.type === "invoice.payment_failed") {
          await pool.query(`UPDATE founding_memberships SET last_payment_failed_at = to_timestamp($2) WHERE id = $1`, [member.id, event.created]);
        }
        await syncMembership(stripe, member.id, ACTOR);
      }
      if (companyId) await checkSubscriptionNow(companyId);
      return;
    }
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const member = await membershipIdBy("stripe_subscription_id", object.id);
      if (member) await syncMembership(stripe, member.id, ACTOR);
      if (companyId) await checkSubscriptionNow(companyId);
      return;
    }
    case "charge.refunded": {
      if (!customerId) return;
      // Events arrive in the webhook's API version, and newer ones omit the invoice. Ask for the
      // charge through our own pinned version, which has it.
      const invoiceId = idOf(((await stripe.charges.retrieve(object.id)) as any).invoice);
      const invoice = invoiceId ? await stripe.invoices.retrieve(invoiceId) : null;
      await recordRefund(customerId, {
        fullyRefunded: object.refunded === true,
        firstPayment: invoice?.billing_reason === "subscription_create",
        amountCents: object.amount_refunded,
        chargeId: object.id,
      });
      return;
    }
  }
}

export async function handleStripeEvent(stripe: Stripe, event: Stripe.Event): Promise<"handled" | "duplicate"> {
  await pool.query(`INSERT INTO stripe_webhook_events (id, type) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING`, [event.id, event.type]);
  const { rows } = await pool.query(`SELECT processed_at FROM stripe_webhook_events WHERE id = $1`, [event.id]);
  if (rows[0]?.processed_at) return "duplicate";
  try {
    await apply(stripe, event);
  } catch (err) {
    await pool.query(`UPDATE stripe_webhook_events SET last_error = $2 WHERE id = $1`, [event.id, String((err as Error).message).slice(0, 300)]);
    throw err;
  }
  await pool.query(`UPDATE stripe_webhook_events SET processed_at = NOW(), last_error = NULL WHERE id = $1`, [event.id]);
  deliverSoon();
  return "handled";
}

export const webhookSecret = () => process.env.STRIPE_LIVE_WEBHOOK_SECRET || process.env.STRIPE_WEBHOOK_SECRET || null;

/**
 * Verifies the signature and acts on the event. Without a signing secret in the environment
 * nothing can be verified, so nothing is done here; the hourly job catches up instead.
 */
export async function processBillingWebhook(payload: Buffer, signature: string): Promise<boolean> {
  const secret = webhookSecret();
  if (!secret) return false;
  const stripe = await getUncachableStripeClient();
  const event = stripe.webhooks.constructEvent(payload, signature, secret);
  await handleStripeEvent(stripe, event);
  return true;
}
