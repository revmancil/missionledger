/** Branded subscription and Founding 50 emails. Every dynamic value is escaped here. */
import {
  FOUNDING, FOUNDING_TERMS, PLANS, TRIAL_DAYS, formatUsd, introDisclosure, isInterval, isPlanKey,
} from "@workspace/pricing";

export type EmailKind =
  | "TRIAL_WELCOME"
  | "FOUNDING_ENROLLED"
  | "TRIAL_ENDING"
  | "PAYMENT_CONFIRMED"
  | "DISCOUNT_ENDING"
  | "STANDARD_RENEWAL"
  | "CAMPAIGN_CLOSED";

export interface EmailContext {
  orgName: string;
  /** Public site, without a trailing slash. */
  siteUrl: string;
  /** Marketing email only. */
  unsubscribeUrl?: string;
  postalAddress?: string;
}

export interface Rendered { subject: string; html: string }

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const longDate = (iso: unknown): string => {
  const d = new Date(String(iso));
  return Number.isNaN(d.getTime())
    ? ""
    : d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
};

const p = (html: string) => `<p style="color:#555;line-height:1.6;margin:0 0 16px;">${html}</p>`;

function layout(heading: string, body: string, ctx: EmailContext, button?: { label: string; path: string }): string {
  const action = button
    ? `<p style="margin:24px 0;"><a href="${escapeHtml(ctx.siteUrl + button.path)}" style="background:#1b3a6b;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600;display:inline-block;">${button.label}</a></p>`
    : "";
  const footer = ctx.unsubscribeUrl
    ? `<p style="color:#999;font-size:12px;line-height:1.5;margin:28px 0 0;">You're receiving this because your organization has a MissionLedger trial.<br>${escapeHtml(ctx.postalAddress ?? "")}<br><a href="${escapeHtml(ctx.unsubscribeUrl)}" style="color:#999;">Unsubscribe from announcements</a></p>`
    : `<p style="color:#999;font-size:13px;margin:28px 0 0;line-height:1.5;">Questions? Reply to this email.</p>`;
  return `<div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:32px 24px;color:#1a1a2e;">
  <div style="margin-bottom:28px;font-size:20px;font-weight:700;color:#1b3a6b;">MissionLedger</div>
  <h2 style="font-size:22px;font-weight:600;margin:0 0 16px;">${heading}</h2>
  ${body}${action}${footer}
</div>`;
}

/** Plan and interval come from stored data; anything unexpected is a bug worth failing on. */
function planFrom(data: Record<string, unknown>) {
  if (!isPlanKey(data.plan) || !isInterval(data.interval)) throw new Error("Email data is missing its plan");
  return { plan: PLANS[data.plan], key: data.plan, interval: data.interval, per: data.interval === "year" ? "a year" : "a month" };
}

export function renderEmail(kind: EmailKind, data: Record<string, unknown>, ctx: EmailContext): Rendered {
  const org = `<strong>${escapeHtml(ctx.orgName)}</strong>`;
  const billing = { label: "View billing", path: "/billing" };

  switch (kind) {
    case "TRIAL_WELCOME": {
      const offer = data.foundingOpen
        ? p(`Our <strong>${FOUNDING.name}</strong> is open: the first ${FOUNDING.capacity} organizations get introductory pricing for their first year. <a href="${escapeHtml(ctx.siteUrl + FOUNDING.path)}">See the terms</a>.`)
        : "";
      return {
        subject: `Welcome to MissionLedger: your ${TRIAL_DAYS}-day free trial is active`,
        html: layout("Welcome to MissionLedger",
          p(`${org} is set up. You have a <strong>${TRIAL_DAYS}-day free trial</strong>, and no card is needed to use it.`) +
          offer + p("When you're ready to continue, choose a plan under <strong>Billing</strong>."),
          ctx, { label: "Open MissionLedger", path: "/dashboard" }),
      };
    }
    case "TRIAL_ENDING":
      return {
        subject: "Your MissionLedger trial ends soon",
        html: layout("Your free trial ends soon",
          p(`The free trial for ${org} ends on <strong>${longDate(data.endsAt)}</strong>. Choose a plan to keep access. Your records stay where they are.`),
          ctx, { label: "Choose a plan", path: "/billing" }),
      };
    case "PAYMENT_CONFIRMED":
      return {
        subject: "Your MissionLedger subscription is confirmed",
        html: layout("Payment received",
          p(`Thank you. The subscription for ${org} is active${typeof data.amountCents === "number" ? `, and we received <strong>${formatUsd(data.amountCents)}</strong>` : ""}.`) +
          p("Receipts, your card and cancellation are all under <strong>Billing</strong>."),
          ctx, billing),
      };
    case "FOUNDING_ENROLLED": {
      const { plan, key, interval } = planFrom(data);
      return {
        subject: `You're founding member #${Number(data.memberNumber)} of MissionLedger`,
        html: layout(`Welcome to the ${FOUNDING.name}`,
          p(`${org} is founding member <strong>#${Number(data.memberNumber)}</strong> on the <strong>${plan.name}</strong> plan.`) +
          p(escapeHtml(introDisclosure(key, interval))) +
          p(`Founding pricing runs until <strong>${longDate(data.discountEndsAt)}</strong>.`) +
          `<ul style="color:#777;font-size:13px;line-height:1.6;padding-left:18px;">${FOUNDING_TERMS.map((t) => `<li>${escapeHtml(t)}</li>`).join("")}</ul>`,
          ctx, billing),
      };
    }
    case "DISCOUNT_ENDING": {
      const { plan, interval, per } = planFrom(data);
      return {
        subject: `Your founding pricing ends in ${Number(data.days)} days`,
        html: layout("Your founding pricing is ending",
          p(`The founding discount for ${org} ends on <strong>${longDate(data.endsAt)}</strong>.`) +
          p(`From then your ${plan.name} subscription renews at the standard price of <strong>${formatUsd(plan.standard[interval])} ${per}</strong>. You don't need to do anything to continue, and you can cancel under Billing.`),
          ctx, billing),
      };
    }
    case "STANDARD_RENEWAL": {
      const { plan, per } = planFrom(data);
      return {
        subject: "Your MissionLedger subscription renewed at the standard price",
        html: layout("Renewed at the standard price",
          p(`The introductory period for ${org} has ended. Your ${plan.name} subscription renewed for <strong>${formatUsd(Number(data.amountCents))}</strong> and continues ${per === "a year" ? "yearly" : "monthly"}.`),
          ctx, billing),
      };
    }
    case "CAMPAIGN_CLOSED":
      return {
        subject: `The MissionLedger ${FOUNDING.name} has closed`,
        html: layout(`The ${FOUNDING.name} has closed`,
          p("Founding pricing is no longer available. Your free trial and our standard plans are unchanged."),
          ctx, { label: "See plans", path: "/pricing" }),
      };
  }
}
