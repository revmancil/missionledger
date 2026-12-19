# Founding 50 Program: implementation plan

Branch: `feature/founding-50-program` (from `main` at `b68f3ab`). Written 2026-12-18.

## What exists today

| Area | Where | Notes |
|---|---|---|
| Billing API | `api-server/src/routes/stripe.ts` | Checkout, plan change and portal. Client sends a Stripe price ID, validated against active prices. |
| Access | `lib/subscriptionSync.ts`, `lib/auth.ts` | Asks Stripe directly, so access does not depend on webhooks. 14-day trial from `companies.created_at`, no card. |
| Entitlements | `lib/entitlements.ts` | By Stripe **product name**. Only Enterprise features are gated. |
| Webhooks | `app.ts`, `lib/webhookHandlers.ts` | Only mirrors Stripe into `stripe.*` tables. No business events handled. |
| Schema | `ensureSchema()` in `api-server/src/index.ts` | The only production migration path. |
| Platform admin | `routes/master-admin.ts`, `pages/admin/` | `requirePlatformAdmin`. |
| Email | `lib/email.ts` (Resend) | No scheduler, no retry, no opt-out record. |
| Marketing | `artifacts/missionledger/src/marketing/` | Live pages. `src/pages/{pricing,landing,about,features,compare-quickbooks}.tsx` are not imported anywhere. |

## Inconsistencies found

1. **The API rewrites Stripe prices at startup.** `seedStripeProductsIfNeeded()` archives any price that differs from its hard-coded list and creates a new one. Changing that list and deploying would alter live Stripe with no approval.
2. Three different price lists: startup seed and marketing ($24.99 / $49.99 / $99.99, Custom $149), `seeds/stripe-products.ts` and `replit.md` ($19 / $49 / $99).
3. Advertised but not built: **API access**, **scheduled reports**, **recurring gifts**.
4. Advertised but not enforced: Starter's 1 bank account and 500 transactions, user limits, and Professional-only reconciliation, period close and pledges.
5. "Book a demo" only opens the pricing page.
6. Privacy and Terms list `@missionledger.app` addresses while the site is `missionledger.fund`.

This change fixes 1, 2, 3 and 5. It does not add limits (4), because that could lock existing customers out of features they use today. 6 needs a decision about which mailboxes exist.

## Design

**One price list.** New package `lib/pricing` (`@workspace/pricing`) used by the API, marketing pages, billing page, emails and the provisioning script. Stripe prices are found by lookup key and rejected if the amount differs from the list.

**Server chooses the price.** Checkout takes `{plan, interval}`. The browser never sends an amount, price ID or coupon.

**Discounts.** Fixed-amount Stripe coupons, restricted to their product: monthly `repeating` 12 months, annual `once`. Applied by the server. No promotion codes.

**Capacity.** A campaign row is locked (`SELECT ... FOR UPDATE`) while counting confirmed members plus unexpired reservations. Unique constraints back it up. An expired reservation is released only after Stripe confirms that its checkout session is unpaid and expired; if Stripe cannot be reached the spot stays held. Membership numbers are assigned on confirmed payment and never reused.

**Confirmation** happens from whichever arrives first: webhook, the return from checkout, the billing page, or an hourly reconciliation. All are idempotent.

**Founding members cannot self-switch** plan or interval: a fixed-amount coupon moved to a cheaper plan would mis-price it. Their billing portal allows card, invoices and cancellation only. Support handles changes.

**Not eligible:** organizations that have ever paid, complimentary accounts, a second organization with the same EIN as a member, anyone who already used a membership.

**Database** (all added in `ensureSchema`, additive only): `founding_campaigns`, `founding_memberships`, `founding_audit_log` (append-only by trigger), `stripe_webhook_events`, `email_outbox`, `org_attribution`, `marketing_visits`, `sales_leads`, plus `companies.marketing_opt_out`.

**Scheduled work.** An hourly in-process job: release or confirm reservations, mark discounts expired, send due reminders. Emails are keyed so each is sent once.

**Attribution.** First-party only: UTM, referrer host and path, referral ID, first and last touch. No third-party analytics, no IP addresses, nothing from accounting data. Honors Do Not Track and Global Privacy Control.

## Phases

1. Price list, remove startup seeding, provisioning script (dry run by default; never archives).
2. Database and membership engine, with tests.
3. Checkout, webhooks, billing page, portal restrictions.
4. Emails and the hourly job.
5. Attribution, `/founding50`, marketing updates, demo requests.
6. Admin dashboard, export, audit history.
7. Tests, browser checks, pull request with rollout and rollback steps.

## Risks and dependencies

- **Standard prices rise** for new customers. Existing subscriptions keep their Stripe price; nothing migrates them.
- **Order matters:** the live prices must be provisioned around the deploy, and the old startup seeder must not run after them. See ROLLOUT.md.
- **Stripe test mode** validation needs a test secret key, which is not on this machine.
- The billing portal's plan list is configured in the Stripe dashboard and must be updated to the new prices.
- Reminders need the API to stay running; a sleeping instance delays them.
- The uncommitted QuickBooks history work also edits `index.ts`, `routes/index.ts` and `App.tsx`, so whichever merges second needs a small merge.
