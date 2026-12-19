import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { PLANS, PLAN_KEYS, INTERVALS, couponId } from "@workspace/pricing";
import { ADMIN_URL, startHarness, type Harness } from "./harness";

describe("Founding 50", { skip: ADMIN_URL ? false : "set TEST_DATABASE_URL to run", timeout: 300_000 }, () => {
  let h: Harness;
  let admin: string;
  let founding: typeof import("../src/lib/founding");
  let catalog: typeof import("../src/lib/stripeCatalog");
  let notifications: typeof import("../src/lib/notifications");
  let jobs: typeof import("../src/lib/billingJobs");
  const sent: { to: string; subject: string; html: string }[] = [];
  const deliver = () => notifications.deliverQueuedEmails(async (to, subject, html) => { sent.push({ to, subject, html }); }, true);

  before(async () => {
    h = await startHarness("founding");
    founding = await import("../src/lib/founding");
    catalog = await import("../src/lib/stripeCatalog");
    notifications = await import("../src/lib/notifications");
    jobs = await import("../src/lib/billingJobs");
    admin = await h.platformAdmin();
  });
  after(async () => { await h?.stop(); });

  // ── helpers ──
  const availability = async () => (await h.call("GET", "/founding/availability")).body;
  const checkout = (token: string, plan = "starter", interval = "month", extra: Record<string, unknown> = { founding: true }) =>
    h.call("POST", "/stripe/checkout", { token, body: { plan, interval, ...extra } });
  const sessionId = (url: string) => url.split("/").pop()!;
  const member = async (companyId: string) => (await h.sql(`SELECT * FROM founding_memberships WHERE company_id = $1`, [companyId]))[0];
  const audits = async (companyId: string) =>
    (await h.sql(`SELECT action FROM founding_audit_log WHERE company_id = $1 ORDER BY id`, [companyId])).map((r) => r.action);
  const emails = async (companyId: string) =>
    (await h.sql(`SELECT kind FROM email_outbox WHERE company_id = $1 ORDER BY id`, [companyId])).map((r) => r.kind);
  const setStatus = (status: string) => h.call("POST", "/master-admin/founding/status", { token: admin, body: { status } });

  /** Checkout, pay on the stand-in page, and deliver Stripe's event. */
  async function enroll(plan = "starter", interval = "month", overrides: Parameters<Harness["org"]>[0] = {}) {
    const o = await h.org(overrides);
    const res = await checkout(o.token, plan, interval);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const paid = h.stripe.pay(sessionId(res.body.url));
    assert.equal((await h.webhook("checkout.session.completed", paid.session)).status, 200);
    return { ...o, ...paid };
  }

  /** Fills the program up to a number of members without going through Stripe. */
  async function fillTo(count: number) {
    await h.sql(
      `INSERT INTO founding_memberships (campaign_id, company_id, member_number, status, plan, billing_interval, standard_price_cents, founding_price_cents)
       SELECT 'founding50', 'filler_' || n, n, 'ACTIVE', 'starter', 'month', 2900, 1900
         FROM generate_series((SELECT COALESCE(MAX(member_number), 0) + 1 FROM founding_memberships), $1::int) n`,
      [count],
    );
  }
  const clearMembers = () => h.sql(`DELETE FROM founding_memberships`);

  // ── before activation ──
  test("the program cannot be activated until Stripe is provisioned", async () => {
    assert.equal((await availability()).status, "NOT_OPEN");
    const res = await setStatus("ACTIVE");
    assert.equal(res.status, 409);
    assert.ok(res.body.problems.length >= 7);
    await catalog.provisionCatalog(h.stripe.client, true);
    catalog.forgetCatalog();
  });

  test("standard checkout works for all six plan and interval combinations", async () => {
    for (const plan of PLAN_KEYS) {
      for (const interval of INTERVALS) {
        const o = await h.org();
        const res = await checkout(o.token, plan, interval, {});
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.founding, false);
        const session = h.stripe.db.sessions.get(sessionId(res.body.url))!;
        assert.equal(session.amount_total, PLANS[plan].standard[interval]);
        assert.equal(session.params.discounts, undefined);
      }
    }
  });

  test("an unopened program refuses a founding promise rather than charging more", async () => {
    const o = await h.org();
    const res = await checkout(o.token);
    assert.equal(res.status, 409);
    assert.equal(res.body.code, "FOUNDING_UNAVAILABLE");
  });

  test("all six founding combinations charge the official price and get a number", async () => {
    assert.equal((await setStatus("ACTIVE")).status, 200);
    let expected = 0;
    for (const plan of PLAN_KEYS) {
      for (const interval of INTERVALS) {
        const o = await enroll(plan, interval);
        const m = await member(o.companyId);
        assert.equal(o.session.amount_total, PLANS[plan].founding[interval]);
        assert.equal(o.session.params.discounts[0].coupon, couponId(plan, interval));
        assert.match(o.session.params.custom_text.submit.message, /then \$/);
        assert.equal(m.member_number, ++expected);
        assert.equal(m.status, "ACTIVE");
        assert.equal(m.founding_price_cents, PLANS[plan].founding[interval]);
        const months = (m.discount_ends_at - m.first_payment_at) / (30.44 * 86_400_000);
        assert.ok(months > 11.8 && months < 12.2, `discount runs ${months} months`);
        const [company] = await h.sql(`SELECT subscription_status FROM companies WHERE id = $1`, [o.companyId]);
        assert.equal(company.subscription_status, "ACTIVE");
      }
    }
    assert.equal((await availability()).remaining, 44);
  });

  test("duplicate and repeated webhooks change nothing", async () => {
    const o = await h.org();
    const res = await checkout(o.token, "professional", "month");
    const paid = h.stripe.pay(sessionId(res.body.url));
    const id = "evt_duplicate";
    for (let i = 0; i < 3; i++) assert.equal((await h.webhook("checkout.session.completed", paid.session, { id })).status, 200);
    assert.equal((await h.webhook("checkout.session.completed", paid.session)).status, 200); // same payment, new event id
    await Promise.all([1, 2, 3].map(() => h.call("POST", "/stripe/checkout/confirm", { token: o.token, body: { sessionId: paid.session.id } })));
    assert.equal((await h.sql(`SELECT COUNT(*)::int n FROM founding_memberships WHERE company_id = $1`, [o.companyId]))[0].n, 1);
    assert.equal((await audits(o.companyId)).filter((a) => a === "ENROLLED").length, 1);
    assert.deepEqual((await emails(o.companyId)).sort(), ["FOUNDING_ENROLLED", "PAYMENT_CONFIRMED"]);
    sent.length = 0;
    await deliver();
    await deliver();
    assert.equal(sent.filter((e) => e.html.includes("Test Org") && e.subject.includes("founding member")).length, sent.filter((e) => e.subject.includes("founding member")).length);
  });

  test("an unsigned or wrongly signed webhook is rejected", async () => {
    const res = await h.webhook("checkout.session.completed", { id: "cs_fake" }, { secret: "whsec_wrong" });
    assert.equal(res.status, 400);
  });

  test("manipulated prices, coupons and plans are not accepted", async () => {
    const o = await h.org();
    for (const body of [{ priceId: "price_bogus" }, { plan: "custom", interval: "month" }, { plan: "starter", interval: "week" }, {}]) {
      assert.equal((await h.call("POST", "/stripe/checkout", { token: o.token, body })).status, 400, JSON.stringify(body));
    }
    const res = await checkout(o.token, "enterprise", "year", { founding: true, amount: 1, coupon: "free", discounts: [{ coupon: "x" }], unit_amount: 0 });
    const session = h.stripe.db.sessions.get(sessionId(res.body.url))!;
    assert.equal(session.amount_total, 99000);
    await h.call("POST", "/stripe/checkout/cancel", { token: o.token });
  });

  test("a failed or unfinished payment uses no spot", async () => {
    const before = await availability();
    const o = await h.org();
    const res = await checkout(o.token);
    assert.equal((await availability()).remaining, before.remaining - 1, "held while paying");
    const session = h.stripe.db.sessions.get(sessionId(res.body.url))!;
    await h.webhook("checkout.session.completed", { ...session, status: "complete" }); // Stripe still says unpaid
    assert.equal((await member(o.companyId)).member_number, null);
    await h.call("POST", "/stripe/checkout/cancel", { token: o.token });
    assert.equal((await member(o.companyId)).status, "RELEASED");
    assert.equal((await availability()).remaining, before.remaining);
    assert.equal(h.stripe.db.sessions.get(session.id)!.status, "expired");
  });

  test("an abandoned checkout is released only once Stripe confirms it can't be paid", async () => {
    const before = await availability();
    const o = await h.org();
    await checkout(o.token);
    await h.sql(`UPDATE founding_memberships SET reservation_expires_at = NOW() - INTERVAL '1 minute' WHERE company_id = $1`, [o.companyId]);
    h.stripe.state.down = true;
    await founding.sweepReservations(h.stripe.client);
    assert.equal((await member(o.companyId)).status, "RESERVED", "Stripe unreachable: stays held");
    h.stripe.state.down = false;
    await founding.sweepReservations(h.stripe.client);
    assert.equal((await member(o.companyId)).status, "RELEASED");
    assert.equal((await availability()).remaining, before.remaining);
    assert.ok((await audits(o.companyId)).includes("RESERVATION_RELEASED"));
  });

  test("a payment whose webhook never arrived is confirmed, not released", async () => {
    const o = await h.org();
    const res = await checkout(o.token);
    h.stripe.pay(sessionId(res.body.url));
    await h.sql(`UPDATE founding_memberships SET reservation_expires_at = NOW() - INTERVAL '1 hour' WHERE company_id = $1`, [o.companyId]);
    await founding.sweepReservations(h.stripe.client);
    const m = await member(o.companyId);
    assert.equal(m.status, "ACTIVE");
    assert.ok(m.member_number > 0);
  });

  test("asking again returns the same payment page; a different choice replaces it", async () => {
    const o = await h.org();
    const first = await checkout(o.token, "starter", "month");
    assert.equal((await checkout(o.token, "starter", "month")).body.url, first.body.url);
    const second = await checkout(o.token, "professional", "year");
    assert.notEqual(second.body.url, first.body.url);
    assert.equal(h.stripe.db.sessions.get(sessionId(first.body.url))!.status, "expired");
    assert.equal((await h.sql(`SELECT COUNT(*)::int n FROM founding_memberships WHERE company_id = $1`, [o.companyId]))[0].n, 1);
    await h.call("POST", "/stripe/checkout/cancel", { token: o.token });
  });

  test("the 50th organization gets the last spot and the 51st does not", async () => {
    await clearMembers();
    await fillTo(49);
    assert.equal((await availability()).remaining, 1);
    const last = await enroll("enterprise", "year");
    assert.equal((await member(last.companyId)).member_number, 50);
    assert.equal((await availability()).status, "FULL");
    const o = await h.org();
    const refused = await checkout(o.token);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "FOUNDING_UNAVAILABLE");
    const standard = await checkout(o.token, "starter", "month", {});
    assert.equal(h.stripe.db.sessions.get(sessionId(standard.body.url))!.amount_total, 2900);
  });

  test("simultaneous checkouts for the final spot give it to exactly one", async () => {
    await clearMembers();
    await fillTo(49);
    const orgs = [];
    for (let i = 0; i < 12; i++) orgs.push(await h.org());
    const results = await Promise.all(orgs.map((o) => checkout(o.token)));
    assert.equal(results.filter((r) => r.status === 200).length, 1, results.map((r) => r.status).join());
    assert.equal(results.filter((r) => r.status === 409).length, 11);
    const [held] = await h.sql(`SELECT COUNT(*)::int n FROM founding_memberships WHERE status = 'RESERVED'`);
    assert.equal(held.n, 1);
    await clearMembers();
  });

  test("one organization clicking many times holds one spot", async () => {
    const o = await h.org();
    const results = await Promise.all(Array.from({ length: 6 }, () => checkout(o.token)));
    assert.ok(results.every((r) => r.status === 200 || r.status === 409), results.map((r) => r.status).join());
    const open = [...h.stripe.db.sessions.values()].filter((s) => s.status === "open" && s.metadata.companyId === o.companyId);
    assert.equal(open.length, 1);
    await h.call("POST", "/stripe/checkout/cancel", { token: o.token });
  });

  test("a second organization with the same EIN can't take another spot", async () => {
    await enroll("starter", "month", { ein: "55-1234567" });
    const twin = await h.org({ ein: "551234567" });
    const res = await checkout(twin.token);
    assert.equal(res.status, 409);
    assert.match(res.body.error, /EIN/);
  });

  test("cancelling does not give the spot back, and subscribing again is at standard price", async () => {
    const o = await enroll("professional", "month");
    const before = await availability();
    const sub = h.stripe.db.subscriptions.get(o.subscription.id)!;
    sub.cancel_at_period_end = true;
    await h.webhook("customer.subscription.updated", sub);
    assert.equal((await member(o.companyId)).cancel_at_period_end, true);
    sub.status = "canceled";
    sub.canceled_at = Math.floor(Date.now() / 1000);
    await h.webhook("customer.subscription.deleted", sub);
    assert.equal((await member(o.companyId)).status, "CANCELLED");
    assert.equal((await availability()).remaining, before.remaining);
    const actions = await audits(o.companyId);
    assert.ok(actions.includes("CANCELLATION_SCHEDULED") && actions.includes("CANCELLED"), actions.join());

    const again = await checkout(o.token, "professional", "month", {});
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(h.stripe.db.sessions.get(sessionId(again.body.url))!.amount_total, 6900);
    assert.equal((await checkout(o.token)).status, 409, "a founding price can't be promised again");
  });

  test("founding members can't switch plans themselves, and get the restricted billing portal", async () => {
    const o = await enroll("enterprise", "month");
    const change = await h.call("POST", "/stripe/change-plan", { token: o.token, body: { plan: "starter", interval: "month" } });
    assert.equal(change.status, 409);
    assert.equal(change.body.code, "FOUNDING_SUPPORT");
    h.stripe.api.billingPortal.sessions.calls.length = 0;
    assert.equal((await h.call("POST", "/stripe/portal", { token: o.token })).status, 200);
    const config = h.stripe.db.configurations.get(h.stripe.api.billingPortal.sessions.calls[0]!.configuration)!;
    assert.equal(config.features.subscription_update.enabled, false);
  });

  test("the billing page shows the founding terms and savings", async () => {
    const o = await enroll("professional", "month");
    const info = (await h.call("GET", "/stripe/subscription", { token: o.token })).body;
    assert.equal(info.founding.discountActive, true);
    assert.equal(info.founding.standardPriceCents, 6900);
    assert.equal(info.founding.foundingPriceCents, 4900);
    assert.equal(info.founding.nextAmountCents, 4900);
    assert.equal(info.founding.totalSavingsCents, 2000);
    assert.ok(info.founding.memberNumber > 0);
    assert.ok(info.founding.discountEndsAt && info.founding.nextRenewalAt);
  });

  test("expiry: monthly and annual memberships move to standard pricing once", async () => {
    for (const interval of INTERVALS) {
      const o = await enroll("starter", interval);
      const m = await member(o.companyId);
      await h.sql(`UPDATE founding_memberships SET discount_ends_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [m.id]);
      const sub = h.stripe.db.subscriptions.get(o.subscription.id)!;
      sub.discounts = [];
      const renewal = h.stripe.invoice(sub, PLANS.starter.standard[interval], 0, "subscription_cycle");
      await h.webhook("invoice.paid", renewal);
      await h.webhook("invoice.paid", renewal);
      await jobs.runBillingJobs(true);
      assert.equal((await member(o.companyId)).status, "COMPLETED");
      assert.equal((await audits(o.companyId)).filter((a) => a === "DISCOUNT_EXPIRED").length, 1);
      assert.equal((await emails(o.companyId)).filter((k) => k === "STANDARD_RENEWAL").length, 1);
      // Once the introductory period is over, plan changes are theirs again.
      const change = await h.call("POST", "/stripe/change-plan", { token: o.token, body: { plan: "professional", interval } });
      assert.equal(change.status, 200, JSON.stringify(change.body));
    }
  });

  test("reminders go at 60, 30 and 7 days, once each", async () => {
    const o = await enroll("enterprise", "year");
    const m = await member(o.companyId);
    for (const days of [75, 59, 59, 29, 29, 6, 6]) {
      await h.sql(`UPDATE founding_memberships SET discount_ends_at = NOW() + make_interval(days => $2) WHERE id = $1`, [m.id, days]);
      await notifications.queueDueReminders();
    }
    const rows = await h.sql(`SELECT dedupe_key FROM email_outbox WHERE company_id = $1 AND kind = 'DISCOUNT_ENDING' ORDER BY id`, [o.companyId]);
    assert.deepEqual(rows.map((r) => r.dedupe_key.split(":")[0]), ["discount-ending-60", "discount-ending-30", "discount-ending-7"]);
  });

  test("a trial that is about to end gets one reminder", async () => {
    const soon = await h.org({ createdDaysAgo: 12 });
    const fresh = await h.org();
    const over = await h.org({ createdDaysAgo: 20 });
    await notifications.queueDueReminders();
    await notifications.queueDueReminders();
    assert.deepEqual(await emails(soon.companyId), ["TRIAL_ENDING"]);
    assert.deepEqual(await emails(fresh.companyId), []);
    assert.deepEqual(await emails(over.companyId), []);
  });

  test("a failed renewal is recorded", async () => {
    const o = await enroll("starter", "month");
    const sub = h.stripe.db.subscriptions.get(o.subscription.id)!;
    sub.status = "past_due";
    await h.webhook("invoice.payment_failed", { customer: sub.customer, subscription: sub.id });
    const m = await member(o.companyId);
    assert.equal(m.status, "PAST_DUE");
    assert.ok(m.last_payment_failed_at);
    assert.ok((await audits(o.companyId)).includes("PAYMENT_FAILED"));
    sub.status = "active";
    await h.webhook("customer.subscription.updated", sub);
    assert.ok((await audits(o.companyId)).includes("PAYMENT_RECOVERED"));
  });

  test("a full refund of the first payment is recorded and the spot stays used", async () => {
    const o = await enroll("starter", "year");
    const before = await availability();
    const [invoice] = [...h.stripe.db.invoices.values()].filter((i) => i.subscription === o.subscription.id);
    const charge = { id: `ch_${o.companyId}`, customer: o.subscription.customer, invoice: invoice!.id, refunded: true, amount_refunded: 19000 };
    h.stripe.db.charges.set(charge.id, charge);
    // Newer Stripe API versions leave the invoice off the event, so it has to be looked up.
    const { invoice: _omitted, ...asDelivered } = charge;
    await h.webhook("charge.refunded", asDelivered);
    await h.webhook("charge.refunded", asDelivered);
    assert.equal((await member(o.companyId)).status, "REFUNDED");
    assert.equal((await audits(o.companyId)).filter((a) => a === "REFUND").length, 1);
    assert.equal((await availability()).remaining, before.remaining);
  });

  test("an existing subscriber keeps their price and isn't offered founding", async () => {
    const o = await h.org({ status: "ACTIVE" });
    const product = [...h.stripe.db.products.values()].find((p) => p.name === "Professional")!;
    const old = await h.stripe.api.prices.create({ product: product.id, unit_amount: 4999, currency: "usd", recurring: { interval: "month" } });
    const customer = await h.stripe.api.customers.create({});
    const sub = h.stripe.subscribe(customer.id, old.id);
    h.stripe.invoice(sub, 4999, 0, "subscription_create");
    await h.sql(`UPDATE companies SET stripe_customer_id = $2, stripe_subscription_id = $3 WHERE id = $1`, [o.companyId, customer.id, sub.id]);

    const info = (await h.call("GET", "/stripe/subscription", { token: o.token })).body;
    assert.equal(info.currentPlan.unitAmount, 4999);
    assert.equal(info.foundingOffer, null);
    assert.equal(info.founding, null);
    assert.equal((await checkout(o.token)).status, 409);
    const same = await h.call("POST", "/stripe/change-plan", { token: o.token, body: { plan: "professional", interval: "month" } });
    assert.equal(same.status, 400, "their own plan is not re-priced");
    assert.equal(await founding.checkEligibility(h.stripe.client, o.companyId), "HAS_SUBSCRIBED");
    assert.equal(h.stripe.db.subscriptions.get(sub.id)!.items.data[0].price.unit_amount, 4999);
  });

  test("complimentary organizations are excluded", async () => {
    const o = await h.org({ comped: true });
    assert.equal(await founding.checkEligibility(h.stripe.client, o.companyId), "COMPED");
    assert.equal((await checkout(o.token)).status, 409);
  });

  test("one organization can't see or act on another's checkout", async () => {
    const a = await h.org();
    const b = await h.org();
    const res = await checkout(a.token);
    const id = sessionId(res.body.url);
    h.stripe.pay(id);
    assert.equal((await h.call("POST", "/stripe/checkout/confirm", { token: b.token, body: { sessionId: id } })).status, 404);
    await h.call("POST", "/stripe/checkout/cancel", { token: b.token });
    assert.equal((await member(a.companyId)).status, "RESERVED", "B's cancel doesn't touch A");
    const info = (await h.call("GET", "/stripe/subscription", { token: b.token })).body;
    assert.equal(info.founding, null);
    assert.equal((await h.call("POST", "/stripe/checkout/confirm", { token: a.token, body: { sessionId: id } })).body.paid, true);
    assert.equal((await member(a.companyId)).status, "ACTIVE");
  });

  test("only platform administrators reach the program's admin tools", async () => {
    const o = await h.org();
    const routes: [string, string][] = [
      ["GET", "summary"], ["GET", "enrollments"], ["GET", "export.csv"], ["GET", "audit"], ["GET", "funnel"],
      ["GET", "leads"], ["GET", "preflight"], ["POST", "status"], ["POST", "reconcile"], ["POST", "closure-notice"],
    ];
    for (const [method, route] of routes) {
      const url = `/master-admin/founding/${route}`;
      assert.equal((await h.call(method, url)).status, 401, `${route} anonymous`);
      assert.equal((await h.call(method, url, { token: o.token, body: method === "POST" ? { status: "CLOSED" } : undefined })).status, 403, `${route} org admin`);
    }
    assert.equal((await availability()).status, "ACTIVE");
  });

  test("the admin summary, enrollment search, export and audit history", async () => {
    const summary = (await h.call("GET", "/master-admin/founding/summary", { token: admin })).body;
    assert.ok(summary.campaign.confirmed > 0);
    // Each is rounded from the exact figure, so they can differ by a few cents.
    assert.ok(Math.abs(summary.revenue.arrCents - summary.revenue.mrrCents * 12) <= 6);
    assert.ok(summary.revenue.standardMrrCents >= summary.revenue.mrrCents);
    assert.ok(summary.byPlan.length && summary.byOrgType.length && summary.bySource.length);
    const found = (await h.call("GET", "/master-admin/founding/enrollments?status=ACTIVE&plan=enterprise", { token: admin })).body.enrollments;
    assert.ok(found.length && found.every((e: any) => e.status === "ACTIVE" && e.plan === "enterprise"));
    assert.equal((await h.call("GET", "/master-admin/founding/enrollments?search=%25nothing", { token: admin })).body.enrollments.length, 0);
    await h.sql(`UPDATE companies SET name = '=HYPERLINK("x")' WHERE id = $1`, [found[0].companyId]);
    const csv = await h.call("GET", "/master-admin/founding/export.csv", { token: admin });
    assert.match(csv.headers.get("content-type")!, /text\/csv/);
    assert.ok(csv.text.includes(`"'=HYPERLINK(""x"")"`), "formulas are neutralized");
    const log = (await h.call("GET", "/master-admin/founding/audit", { token: admin })).body.entries;
    assert.ok(log.some((e: any) => e.action === "DATA_EXPORTED") && log.some((e: any) => e.action === "CAMPAIGN_ACTIVATED"));
  });

  test("the audit history cannot be edited or deleted", async () => {
    await assert.rejects(h.sql(`UPDATE founding_audit_log SET action = 'X'`), /append-only/);
    await assert.rejects(h.sql(`DELETE FROM founding_audit_log`), /append-only/);
    await assert.rejects(h.sql(`TRUNCATE founding_audit_log`), /append-only/);
  });

  test("the database refuses a 51st number or a duplicate", async () => {
    const insert = (n: number, company: string) => h.sql(
      `INSERT INTO founding_memberships (campaign_id, company_id, member_number, status, plan, billing_interval, standard_price_cents, founding_price_cents)
       VALUES ('founding50', $2, $1, 'ACTIVE', 'starter', 'month', 2900, 1900)`, [n, company]);
    await assert.rejects(insert(51, "x1"), /check constraint/);
    const [taken] = await h.sql(`SELECT member_number FROM founding_memberships WHERE member_number IS NOT NULL LIMIT 1`);
    await assert.rejects(insert(taken.member_number, "x2"), /duplicate key/);
  });

  test("registration records attribution and queues one welcome email", async () => {
    const res = await h.call("POST", "/auth/register", { body: {
      organizationName: "Hope Chapel", ein: "12-7654321", organizationType: "CHURCH", adminName: "A",
      adminEmail: "a@hope.test", adminUserId: "hopeadmin", password: "Sturdy-Passphrase-2026!",
      attribution: { visitorId: "visitor-abcdef12", first: { utm_source: "Partner", utm_campaign: "launch" }, last: { ref: "diocese" } },
    } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const [company] = await h.sql(`SELECT id FROM companies WHERE name = 'Hope Chapel'`);
    const [a] = await h.sql(`SELECT * FROM org_attribution WHERE company_id = $1`, [company.id]);
    assert.equal(a.first_touch.utm_source, "Partner");
    assert.equal(a.last_touch.ref, "diocese");
    assert.deepEqual(await emails(company.id), ["TRIAL_WELCOME"]);
  });

  test("visits and demo requests are recorded, and the report says what it doesn't know", async () => {
    for (let i = 0; i < 3; i++) await h.call("POST", "/marketing/visit", { body: { visitorId: "visitor-abcdef12", page: "founding50", touch: { utm_source: "x" } } });
    assert.equal((await h.call("POST", "/marketing/visit", { body: { visitorId: "v", page: "founding50" } })).status, 400);
    assert.equal((await h.sql(`SELECT COUNT(*)::int n FROM marketing_visits`))[0].n, 1);
    assert.equal((await h.call("POST", "/marketing/demo", { body: { name: "B", email: "b@c.test", organization: "Org" } })).status, 200);
    assert.equal((await h.call("POST", "/marketing/demo", { body: { name: "B", email: "nope", organization: "Org" } })).status, 400);
    assert.equal((await h.call("POST", "/marketing/demo", { body: { name: "bot", email: "b@c.test", organization: "Org", website: "spam" } })).status, 200);
    assert.equal((await h.sql(`SELECT COUNT(*)::int n FROM sales_leads`))[0].n, 1);
    const funnel = (await h.call("GET", "/master-admin/founding/funnel", { token: admin })).body;
    assert.equal(funnel.landingPageVisitors, 1);
    assert.ok(funnel.trialRegistrations >= 1);
    assert.equal(typeof funnel.completedCheckouts, "number");
    delete process.env.STRIPE_WEBHOOK_SECRET;
    assert.equal((await h.call("GET", "/master-admin/founding/funnel", { token: admin })).body.completedCheckouts, null);
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";
  });

  test("pausing closes open payment pages and frees the spots", async () => {
    const o = await h.org();
    const res = await checkout(o.token);
    assert.equal((await setStatus("PAUSED")).status, 200);
    assert.equal(h.stripe.db.sessions.get(sessionId(res.body.url))!.status, "expired");
    assert.equal((await member(o.companyId)).status, "RELEASED");
    const state = await availability();
    assert.equal(state.status, "PAUSED");
    assert.equal(state.remaining, null);
    assert.equal((await setStatus("ACTIVE")).status, 200);
  });

  test("closing is permanent, and the announcement respects unsubscribes", async () => {
    const early = await h.call("POST", "/master-admin/founding/closure-notice", { token: admin });
    assert.equal(early.status, 409);
    assert.equal((await setStatus("CLOSED")).status, 200);
    assert.equal((await availability()).status, "CLOSED");
    assert.equal((await setStatus("ACTIVE")).status, 409);
    const noAddress = await h.call("POST", "/master-admin/founding/closure-notice", { token: admin });
    assert.match(noAddress.body.error, /MARKETING_POSTAL_ADDRESS/);

    process.env.MARKETING_POSTAL_ADDRESS = "1 Main Street";
    const reader = await h.org();
    const optedOut = await h.org();
    const token = notifications.unsubscribeToken(optedOut.companyId);
    const page = await h.call("GET", `/marketing/unsubscribe?token=${token}`);
    assert.equal(page.status, 200);
    assert.equal((await h.sql(`SELECT marketing_opt_out FROM companies WHERE id = $1`, [optedOut.companyId]))[0].marketing_opt_out, false, "opening the link changes nothing");
    await h.call("POST", "/marketing/unsubscribe", { raw: `token=${token}`, headers: { "content-type": "application/x-www-form-urlencoded" } });
    // An unsubscribe link is not a sign-in.
    assert.equal((await h.call("GET", "/stripe/subscription", { token })).status, 401);

    assert.ok((await h.call("POST", "/master-admin/founding/closure-notice", { token: admin })).body.queued > 0);
    assert.equal((await h.call("POST", "/master-admin/founding/closure-notice", { token: admin })).body.queued, 0);
    assert.deepEqual(await emails(reader.companyId), ["CAMPAIGN_CLOSED"]);
    assert.deepEqual(await emails(optedOut.companyId), []);
    sent.length = 0;
    await deliver();
    const announcement = sent.find((e) => e.subject.includes("has closed"))!;
    assert.match(announcement.html, /Unsubscribe from announcements/);
    assert.match(announcement.html, /1 Main Street/);
  });

  test("availability says so, rather than inventing a number, when the database can't be read", async () => {
    await h.sql(`ALTER TABLE founding_campaigns RENAME TO founding_campaigns_away`);
    const res = await h.call("GET", "/founding/availability");
    assert.equal(res.status, 503);
    assert.equal(res.body.remaining, undefined);
    await h.sql(`ALTER TABLE founding_campaigns_away RENAME TO founding_campaigns`);
  });
});
