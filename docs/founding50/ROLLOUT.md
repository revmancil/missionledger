# Founding 50: setup, rollout and rollback

Nothing here happens by itself. Merging deploys the code; Stripe is changed only when you run
the provisioning script; the program opens only when a platform administrator presses
**Activate**.

## What changes for customers the moment this is deployed

- Public prices become Starter $29 / $290, Professional $69 / $690, Enterprise $149 / $1,490.
  The site advertised $24.99, $49.99 and $99.99 before this change.
- Custom shows "Contact sales" instead of $149 a month.
- Existing subscribers keep the price they're on. Nothing migrates or re-prices them.
- New checkouts answer "That plan is being updated" until the prices are provisioned
  (step 4). Do steps 3 and 4 back to back, at a quiet time.
- The Founding 50 page is reachable at `/founding50` but says enrollment isn't open.

## Environment variables (API service)

| Variable | Needed for | Notes |
|---|---|---|
| `STRIPE_SECRET_KEY` or `STRIPE_LIVE_SECRET_KEY` | All billing | The live one wins if both are set. |
| `STRIPE_LIVE_WEBHOOK_SECRET` or `STRIPE_WEBHOOK_SECRET` | Webhooks | Signing secret of the endpoint in step 5. |
| `FRONTEND_URL` | Checkout return and email links | `https://missionledger.fund` |
| `CORS_ORIGIN` | The website calling the API | Already required today. |
| `RESEND_API_KEY`, `EMAIL_FROM` | All program emails | Without them emails queue and are not sent; queued mail older than 7 days is dropped. |
| `SALES_EMAIL` | New. Where demo and Custom requests are emailed | Requests are saved and listed in the admin dashboard either way. |
| `MARKETING_POSTAL_ADDRESS` | New. Closure announcement and marketing email footer | A real mailing address. The closure announcement is refused without it. |

## Step 1. Try it in Stripe test mode

This has **not** been done: no Stripe test key was available while this was built. Do it before
merging. You need a test secret key, a scratch database and the API running locally with that
key.

Until this branch is merged, the script exists only on it: run these from a checkout of
`feature/founding-50-program`.

```powershell
$env:STRIPE_SECRET_KEY = "<your sk_test_ key>"
pnpm --filter @workspace/api-server stripe:provision
pnpm --filter @workspace/api-server stripe:provision --apply
```

Then check, with test card `4242 4242 4242 4242`:

1. Activate the program in the admin dashboard.
2. Subscribe monthly and, with a second organization, annually. Confirm the amount Stripe
   shows equals the founding price.
3. **Monthly discount length.** In a Stripe *test clock*, advance a monthly founding
   subscription 13 months. Invoices 1 to 12 must be discounted and invoice 13 must be the
   standard price. This depends on Stripe's coupon timing and only a test clock proves it.
4. Advance an annual founding subscription one year: the renewal must be the standard price.
5. Open Manage Billing as a founding member: no plan switching offered; card and cancel are.
6. Subscribe with the good card, then change the card to `4000 0000 0000 0341` in Manage
   Billing and advance the test clock to the renewal: the dashboard shows it past due.
   (Used at the first checkout, that card just fails the purchase.)
7. Refund a first payment in Stripe and confirm the membership shows Refunded.

## Step 2. Before merging

- Back up the database.
- In live Stripe, check there is at most **one active product** named each of Starter,
  Professional and Enterprise. The script stops if there are duplicates.
- Look at which subscriptions use the old prices. The script never archives anything; leave
  old prices active until you have decided what to do with them.

## Step 3. Merge and deploy

Merging to `main` deploys the website (Vercel) and the API (Render). The API creates its new
tables at startup. Check the logs for `FOUNDING SCHEMA FAILED`; if it appears, the rest of the
app still runs but the program won't work.

## Step 4. Provision live Stripe

Run on your own computer. Don't share the key.

```powershell
$env:STRIPE_LIVE_SECRET_KEY = "<your sk_live_ key>"
pnpm --filter @workspace/api-server stripe:provision
```

Read the dry run. Then:

```powershell
pnpm --filter @workspace/api-server stripe:provision --apply --live
```

It labels or creates six prices, creates six coupons and a restricted billing portal for
founding members. It is safe to run again.

## Step 5. Stripe dashboard settings

1. **Webhook endpoint** `https://missionledger-api.onrender.com/api/stripe/webhook` with:
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
   `checkout.session.expired`, `invoice.paid`, `invoice.payment_failed`,
   `customer.subscription.updated`, `customer.subscription.deleted`, `charge.refunded`.
   Put its signing secret on the API service.
2. **Default billing portal**: update the list of plans customers may switch to so it has the
   six new prices. Plan changes from the billing page fail until this is done.
3. Keep the portal's **login link disabled**. A founding member who reached the default portal
   that way could switch plans while keeping a discount meant for another plan.

## Step 6. Open the program

Admin dashboard → Founding 50 → **Check Stripe**, then **Activate**. Activation is refused
while anything is missing. Make one real purchase yourself and refund it only if you accept
that it uses one of the 50 places: places are never given back.

## Running it

- **Pause** stops new checkouts and closes open payment pages. It can be undone.
- **Close** is permanent.
- **Reconcile** settles abandoned checkouts and refreshes memberships from Stripe. This also
  runs every 5 minutes (reservations) and hourly (memberships and reminder emails).
- A founding member who wants a different plan or interval during the first year contacts
  support. Before changing anything in Stripe, decide what discount should apply to the new
  price and keep the original end date.
- An audit entry `PAID_WITHOUT_SPOT` means someone paid the founding price with no place
  left. It should never happen; handle it by hand.

## Rollback

**To stop the program:** press **Pause**. Nothing else is needed, and existing members keep
their terms.

**To undo the code: do not simply revert the merge.** The previous version creates and
archives Stripe prices every time it starts, so it would archive the new prices and recreate
the old ones. If you must revert:

1. Pause the program first.
2. Revert, but keep the startup price seeder (`seedStripeProductsIfNeeded` in
   `artifacts/api-server/src/index.ts`) removed.
3. Keep the new database tables. They are additive and the old code ignores them.
4. Cancel nothing in Stripe: existing founding subscriptions keep their coupons and end their
   discounts on schedule without this code.

## Known limitations

- Stripe test mode has not been exercised; the automated tests use a stand-in for Stripe.
- Plan limits (bank accounts, transactions, users) are advertised but were not enforced
  before this work and still are not.
- One organization per EIN can hold a founding place. An organization that registers again
  with a different or no EIN is not detected.
- A partial refund does not change a membership's status.
- "Revenue by source" covers founding memberships only, and visitor counts exclude browsers
  that ask not to be tracked.
- "Completed checkouts" counts webhook events, so it starts from zero when the webhook is set up.
- The terms and privacy pages use `@missionledger.app` addresses while the site is
  `missionledger.fund`. Confirm which mailbox is monitored.
- The privacy policy gained a paragraph about first-party campaign tracking. Have it reviewed.
- The pages `pages/pricing.tsx`, `landing.tsx`, `about.tsx`, `features.tsx` and
  `compare-quickbooks.tsx` are not used by the app and were not updated.
