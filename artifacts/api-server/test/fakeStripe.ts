/**
 * An in-memory stand-in for the parts of Stripe the billing code uses. It is not Stripe:
 * it exists to test our logic, and the journey still has to be checked in Stripe test mode.
 */
import Stripe from "stripe";

type Any = Record<string, any>;
const now = () => Math.floor(Date.now() / 1000);
const missing = (what: string) => Object.assign(new Error(`No such ${what}`), { code: "resource_missing", statusCode: 404 });
const list = <T>(data: T[]) => {
  const result = Promise.resolve({ data, has_more: false }) as Promise<{ data: T[]; has_more: boolean }> & AsyncIterable<T>;
  (result as Any)[Symbol.asyncIterator] = async function* () { yield* data; };
  return result;
};

export function createFakeStripe() {
  let seq = 0;
  const id = (prefix: string) => `${prefix}_${++seq}`;
  const db = {
    charges: new Map<string, Any>(),
    products: new Map<string, Any>(),
    prices: new Map<string, Any>(),
    coupons: new Map<string, Any>(),
    configurations: new Map<string, Any>(),
    customers: new Map<string, Any>(),
    sessions: new Map<string, Any>(),
    subscriptions: new Map<string, Any>(),
    invoices: new Map<string, Any>(),
  };
  /** Set to make the next calls fail, as if Stripe were unreachable. */
  const state = { down: false, writes: 0 };
  const up = () => { if (state.down) throw new Error("Stripe is unreachable"); };
  const write = () => { up(); state.writes++; };
  const get = (map: Map<string, Any>, key: string, what: string) => {
    up();
    const found = map.get(key);
    if (!found) throw missing(what);
    return structuredClone(found);
  };
  const webhooks = new Stripe("sk_test_fake").webhooks;

  const api = {
    webhooks,
    products: {
      list: (q: Any = {}) => { up(); return list([...db.products.values()].filter((p) => q.active === undefined || p.active === q.active)); },
      retrieve: async (key: string) => get(db.products, key, "product"),
      create: async (p: Any) => { write(); const made = { id: id("prod"), active: true, metadata: {}, ...p }; db.products.set(made.id, made); return made; },
    },
    prices: {
      list: async (q: Any = {}) => {
        up();
        const data = [...db.prices.values()].filter((p) =>
          (q.active === undefined || p.active === q.active) &&
          (!q.product || p.product === q.product) &&
          (!q.lookup_keys || q.lookup_keys.includes(p.lookup_key)),
        ).map((p) => (q.expand?.includes("data.product") ? { ...p, product: db.products.get(p.product) } : { ...p }));
        return { data, has_more: false };
      },
      create: async (p: Any) => {
        write();
        if (p.transfer_lookup_key) for (const other of db.prices.values()) if (other.lookup_key === p.lookup_key) other.lookup_key = null;
        const made = { id: id("price"), active: true, lookup_key: null, ...p, recurring: { interval_count: 1, ...p.recurring } };
        db.prices.set(made.id, made);
        return made;
      },
      update: async (key: string, changes: Any) => {
        write();
        const price = db.prices.get(key)!;
        if (changes.transfer_lookup_key) for (const other of db.prices.values()) if (other.lookup_key === changes.lookup_key) other.lookup_key = null;
        Object.assign(price, changes);
        return price;
      },
    },
    coupons: {
      retrieve: async (key: string) => get(db.coupons, key, "coupon"),
      create: async (c: Any) => { write(); const made = { valid: true, ...c }; db.coupons.set(made.id, made); return made; },
    },
    billingPortal: {
      configurations: {
        list: async () => { up(); return { data: [...db.configurations.values()], has_more: false }; },
        create: async (c: Any) => { write(); const made = { id: id("bpc"), active: true, ...c }; db.configurations.set(made.id, made); return made; },
      },
      sessions: {
        calls: [] as Any[],
        create: async function (p: Any) { up(); this.calls.push(p); return { url: `https://portal.example/${id("bps")}` }; },
      },
    },
    customers: {
      create: async (c: Any) => { write(); const made = { id: id("cus"), ...c }; db.customers.set(made.id, made); return made; },
    },
    checkout: {
      sessions: {
        create: async (p: Any) => {
          write();
          if (p.expires_at && p.expires_at < now() + 30 * 60) throw new Error("expires_at must be at least 30 minutes away");
          const price = db.prices.get(p.line_items[0].price);
          if (!price || !price.active) throw missing("price");
          const coupon = p.discounts?.[0] ? db.coupons.get(p.discounts[0].coupon) : null;
          if (p.discounts?.[0] && !coupon) throw missing("coupon");
          if (coupon && !coupon.applies_to.products.includes(price.product)) throw new Error("Coupon does not apply to this product");
          const off = coupon?.amount_off ?? 0;
          const sid = `cs_test_${++seq}`;
          const session = {
            id: sid, object: "checkout.session", url: `https://checkout.example/${sid}`, mode: p.mode,
            status: "open", payment_status: "unpaid", customer: p.customer, metadata: p.metadata ?? {},
            subscription: null, created: now(), expires_at: p.expires_at ?? now() + 24 * 3600,
            amount_total: price.unit_amount - off, total_details: { amount_discount: off }, params: p,
          };
          db.sessions.set(sid, session);
          return structuredClone(session);
        },
        retrieve: async (key: string) => get(db.sessions, key, "session"),
        expire: async (key: string) => {
          write();
          const s = db.sessions.get(key)!;
          if (s.status !== "open") throw new Error("Only open sessions can be expired");
          s.status = "expired";
          return structuredClone(s);
        },
        list: async (q: Any) => { up(); return { data: [...db.sessions.values()].filter((s) => s.customer === q.customer && (!q.status || s.status === q.status)) }; },
      },
    },
    subscriptions: {
      list: async (q: Any) => {
        up();
        return { data: [...db.subscriptions.values()].filter((s) => s.customer === q.customer).map((s) => structuredClone(s)) };
      },
      retrieve: async (key: string) => get(db.subscriptions, key, "subscription"),
    },
    charges: {
      retrieve: async (key: string) => get(db.charges, key, "charge"),
    },
    invoices: {
      list: async (q: Any) => {
        up();
        return {
          data: [...db.invoices.values()].filter((i) =>
            (!q.customer || i.customer === q.customer) && (!q.subscription || i.subscription === q.subscription) && (!q.status || i.status === q.status)),
        };
      },
      retrieve: async (key: string) => get(db.invoices, key, "invoice"),
      retrieveUpcoming: async (q: Any) => {
        up();
        const sub = db.subscriptions.get(q.subscription)!;
        const off = sub.discounts.length && sub.discounts[0].end ? sub.discounts[0].coupon.amount_off : 0;
        return { amount_due: sub.items.data[0].price.unit_amount - off };
      },
    },
  };

  /** A subscription as Stripe would hold it, for a price and optional coupon. */
  function subscribe(customer: string, priceId: string, couponId?: string, extra: Any = {}) {
    const price = db.prices.get(priceId)!;
    const coupon = couponId ? db.coupons.get(couponId)! : null;
    const start = new Date();
    const end = new Date(start);
    if (price.recurring.interval === "month") end.setUTCMonth(end.getUTCMonth() + 1);
    else end.setUTCFullYear(end.getUTCFullYear() + 1);
    const discountEnd = new Date(start);
    discountEnd.setUTCMonth(discountEnd.getUTCMonth() + (coupon?.duration_in_months ?? 0));
    const sid = id("sub");
    const sub = {
      id: sid, customer, status: "active", cancel_at_period_end: false, canceled_at: null,
      current_period_end: Math.floor(end.getTime() / 1000),
      discounts: coupon
        ? [{ coupon, end: coupon.duration === "repeating" ? Math.floor(discountEnd.getTime() / 1000) : null }]
        : [],
      items: { data: [{ id: id("si"), current_period_end: Math.floor(end.getTime() / 1000), price: { id: priceId, product: price.product, unit_amount: price.unit_amount, recurring: price.recurring } }] },
      ...extra,
    };
    db.subscriptions.set(sid, sub);
    return sub;
  }

  function invoice(sub: Any, amount: number, discount: number, reason: string, created = now()) {
    const inv = {
      id: id("in"), customer: sub.customer, subscription: sub.id, status: "paid", amount_paid: amount, created,
      billing_reason: reason, total_discount_amounts: discount ? [{ amount: discount }] : [],
    };
    db.invoices.set(inv.id, inv);
    return inv;
  }

  /** What happens when the customer pays on Stripe's page. */
  function pay(sessionId: string) {
    const s = db.sessions.get(sessionId)!;
    if (s.status !== "open" || s.expires_at <= now()) throw new Error("This payment page is closed");
    const couponId = s.params.discounts?.[0]?.coupon;
    const sub = subscribe(s.customer, s.params.line_items[0].price, couponId);
    invoice(sub, s.amount_total, s.total_details.amount_discount, "subscription_create");
    Object.assign(s, { status: "complete", payment_status: "paid", subscription: sub.id });
    return { session: structuredClone(s), subscription: sub };
  }

  return { client: api as unknown as Stripe, api, db, state, pay, subscribe, invoice };
}

export type FakeStripe = ReturnType<typeof createFakeStripe>;
