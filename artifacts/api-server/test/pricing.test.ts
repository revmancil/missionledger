import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CUSTOM_PLAN, PLANS, PLAN_KEYS, discountCents, firstYearSavingsCents, introDisclosure, isPlanKey, planByName,
} from "@workspace/pricing";
import { createFakeStripe } from "./fakeStripe";
import { foundingPreflight, forgetCatalog, provisionCatalog, resolveCatalog } from "../src/lib/stripeCatalog";
import { renderEmail, type EmailKind } from "../src/lib/emailTemplates";

// Importing this needs a database address, though nothing here connects to one.
process.env.DATABASE_URL ||= "postgres://unused@127.0.0.1:1/unused";
const { cleanTouch, acquisitionSource } = await import("../src/lib/attribution");

const EXPECTED = {
  starter: { standard: [2900, 29000], founding: [1900, 19000], off: [1000, 10000] },
  professional: { standard: [6900, 69000], founding: [4900, 49000], off: [2000, 20000] },
  enterprise: { standard: [14900, 149000], founding: [9900, 99000], off: [5000, 50000] },
} as const;

test("all six standard and founding prices are the official ones", () => {
  assert.deepEqual([...PLAN_KEYS], ["starter", "professional", "enterprise"]);
  for (const key of PLAN_KEYS) {
    const e = EXPECTED[key];
    assert.deepEqual([PLANS[key].standard.month, PLANS[key].standard.year], e.standard, key);
    assert.deepEqual([PLANS[key].founding.month, PLANS[key].founding.year], e.founding, key);
    assert.deepEqual([discountCents(key, "month"), discountCents(key, "year")], e.off, key);
    // Annual is ten months' worth: two months free.
    assert.equal(PLANS[key].standard.year, PLANS[key].standard.month * 10);
    assert.equal(PLANS[key].founding.year, PLANS[key].founding.month * 10);
    assert.equal(firstYearSavingsCents(key, "month"), e.off[0] * 12);
    assert.equal(firstYearSavingsCents(key, "year"), e.off[1]);
  }
  assert.equal(PLANS.professional.popular, true);
});

test("Custom has no price and is not purchasable", () => {
  assert.equal(isPlanKey("custom"), false);
  assert.equal(planByName("Custom"), null);
  assert.equal("standard" in CUSTOM_PLAN, false);
});

test("the disclosure states the introductory term and the renewal price", () => {
  assert.equal(introDisclosure("starter", "month"), "$19 a month for your first 12 months, then $29 a month until you cancel.");
  assert.equal(introDisclosure("enterprise", "year"), "$990 for your first year, then $1,490 a year until you cancel.");
});

test("no plan advertises a feature that is not built", () => {
  const all = [...PLAN_KEYS.flatMap((k) => PLANS[k].features), ...CUSTOM_PLAN.features].join(" | ");
  assert.doesNotMatch(all, /API access|scheduled|recurring/i);
});

async function fakeWithOldPrices() {
  const stripe = createFakeStripe();
  // What production looks like today: the old products and prices.
  for (const [name, month] of [["Starter", 2499], ["Professional", 4999], ["Enterprise", 9999], ["Custom", 14900]] as const) {
    const product = await stripe.api.products.create({ name });
    await stripe.api.prices.create({ product: product.id, unit_amount: month, currency: "usd", recurring: { interval: "month" } });
  }
  stripe.state.writes = 0;
  forgetCatalog();
  return stripe;
}

test("a dry run changes nothing in Stripe", async () => {
  const stripe = await fakeWithOldPrices();
  const steps = await provisionCatalog(stripe.client, false);
  assert.equal(stripe.state.writes, 0);
  assert.ok(steps.some((s) => s.action === "create"));
});

test("provisioning reuses products, keeps old prices, and can be run again", async () => {
  const stripe = await fakeWithOldPrices();
  const products = stripe.db.products.size;
  const old = [...stripe.db.prices.values()].map((p) => p.id);
  assert.ok((await foundingPreflight(stripe.client)).length > 0, "not ready before provisioning");

  await provisionCatalog(stripe.client, true);
  assert.equal(stripe.db.products.size, products, "no duplicate products");
  for (const id of old) assert.equal(stripe.db.prices.get(id)!.active, true, "old price left alone");
  assert.deepEqual(await foundingPreflight(stripe.client), []);
  assert.equal((await resolveCatalog(stripe.client)).prices.length, 6);
  assert.equal(stripe.db.coupons.size, 6);
  const monthly = stripe.db.coupons.get("ml_founding50_professional_month")!;
  assert.deepEqual([monthly.amount_off, monthly.duration, monthly.duration_in_months], [2000, "repeating", 12]);
  const annual = stripe.db.coupons.get("ml_founding50_professional_year")!;
  assert.deepEqual([annual.amount_off, annual.duration], [20000, "once"]);
  const [portal] = [...stripe.db.configurations.values()];
  assert.equal(portal!.features.subscription_update.enabled, false);
  assert.equal(portal!.features.payment_method_update.enabled, true);

  stripe.state.writes = 0;
  const again = await provisionCatalog(stripe.client, true);
  assert.equal(stripe.state.writes, 0);
  assert.ok(again.every((s) => s.action === "ok"));
});

test("a price with the wrong amount is refused", async () => {
  const stripe = await fakeWithOldPrices();
  await provisionCatalog(stripe.client, true);
  const price = [...stripe.db.prices.values()].find((p) => p.lookup_key === "ml_starter_month_2026")!;
  price.unit_amount = 100;
  forgetCatalog();
  const catalog = await resolveCatalog(stripe.client);
  assert.equal(catalog.prices.length, 5);
  assert.match(catalog.problems[0]!, /Starter monthly: the Stripe price is \$1, not \$29/);
});

test("attribution keeps campaign tags only", () => {
  const touch = cleanTouch({
    utm_source: "Newsletter", utm_campaign: "jan", utm_term: "someone@example.com", ip: "10.0.0.1",
    referrer: "https://www.example.org/page?session=secret#x", at: "2026-12-18T10:00:00Z",
  });
  assert.deepEqual(touch, {
    utm_source: "Newsletter", utm_campaign: "jan", referrer: "www.example.org/page", at: "2026-12-18T10:00:00.000Z",
  });
  assert.equal(cleanTouch({ referrer: "javascript:alert(1)" }), null);
  assert.equal(acquisitionSource({ utm_source: "a" }, { utm_source: "B" }), "b");
  assert.equal(acquisitionSource({ referrer: "example.org/x" }, null), "example.org");
  assert.equal(acquisitionSource(null, null), "direct or unknown");
});

test("every email renders and escapes the organization name", () => {
  const data = { plan: "starter", interval: "month", memberNumber: 3, days: 30, amountCents: 2900, endsAt: "2027-12-18", discountEndsAt: "2027-12-18" };
  const kinds: EmailKind[] = ["TRIAL_WELCOME", "FOUNDING_ENROLLED", "TRIAL_ENDING", "PAYMENT_CONFIRMED", "DISCOUNT_ENDING", "STANDARD_RENEWAL", "CAMPAIGN_CLOSED"];
  for (const kind of kinds) {
    const email = renderEmail(kind, data, { orgName: "<b>Grace</b>", siteUrl: "https://x.test", unsubscribeUrl: "https://x.test/u", postalAddress: "1 Main St" });
    assert.ok(email.subject.length > 0, kind);
    assert.ok(!email.html.includes("<b>Grace"), kind);
    assert.ok(!/undefined|NaN|Invalid Date/.test(email.html + email.subject), `${kind}: ${email.html}`);
  }
});
