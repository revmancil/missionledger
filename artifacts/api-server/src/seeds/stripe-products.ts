/**
 * Creates the official prices, founding coupons and founding billing portal in Stripe.
 *
 *   pnpm --filter @workspace/api-server stripe:provision            shows what would change
 *   pnpm --filter @workspace/api-server stripe:provision --apply    makes the changes (test key)
 *   ... --apply --live                                              required for a live key
 *
 * Safe to run again. Nothing is archived, deleted or re-priced.
 */
import Stripe from "stripe";
import { provisionCatalog } from "../lib/stripeCatalog";

async function main() {
  const key = process.env.STRIPE_LIVE_SECRET_KEY || process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("Set STRIPE_SECRET_KEY (test) or STRIPE_LIVE_SECRET_KEY (live) first.");
  const live = /^(sk|rk)_live_/.test(key);
  const apply = process.argv.includes("--apply");
  if (apply && live && !process.argv.includes("--live")) {
    throw new Error("This is a LIVE key. Add --live if you really mean to change live Stripe.");
  }

  console.log(`Stripe ${live ? "LIVE" : "test"} mode. ${apply ? "Applying changes." : "Dry run: nothing will be changed."}\n`);
  const stripe = new Stripe(key, { apiVersion: "2025-01-27.acacia" as any });
  const steps = await provisionCatalog(stripe, apply);
  const mark = { ok: "  ok     ", create: "  CREATE ", label: "  LABEL  ", problem: "  PROBLEM" };
  for (const s of steps) console.log(`${mark[s.action]} ${s.detail}`);

  const problems = steps.filter((s) => s.action === "problem").length;
  const changes = steps.filter((s) => s.action === "create" || s.action === "label").length;
  console.log(`\n${changes} change(s) ${apply ? "made" : "needed"}, ${problems} problem(s).`);
  if (problems) process.exitCode = 1;
}

main().catch((err) => {
  console.error("Provisioning failed:", err.message);
  process.exit(1);
});
