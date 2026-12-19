/**
 * Runs the real API against a throwaway Postgres database, with the stand-in Stripe.
 *
 * Set TEST_DATABASE_URL to a server where databases may be created, for example
 * postgres://postgres:password@127.0.0.1:5432/postgres. Without it these tests are skipped.
 * The database is created from the schema package, then the API's own startup migration runs
 * on it twice, which also proves the migration is repeatable.
 */
import { execFileSync, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import jwt from "jsonwebtoken";
import { createFakeStripe } from "./fakeStripe";

export const ADMIN_URL = process.env.TEST_DATABASE_URL ?? "";
export const WEBHOOK_SECRET = "whsec_test_secret";
const JWT_SECRET = "test-secret-test-secret-test-secret-1234";

const here = path.dirname(fileURLToPath(import.meta.url));
const apiDir = path.resolve(here, "..");
const dbDir = path.resolve(here, "../../../lib/db");
const requireFromDb = createRequire(path.join(dbDir, "package.json"));

async function migrate(url: string): Promise<void> {
  const tsx = path.join(apiDir, "node_modules/tsx/dist/cli.mjs");
  const child = spawn(process.execPath, [tsx, "src/index.ts"], {
    cwd: apiDir,
    env: { ...process.env, DATABASE_URL: url, JWT_SECRET, PORT: String(20000 + Math.floor(Math.random() * 20000)), STRIPE_SECRET_KEY: "", RESEND_API_KEY: "" },
  });
  let out = "";
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Migration timed out:\n${out.slice(-2000)}`)), 90_000);
    const seen = (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("Server listening")) { clearTimeout(timer); resolve(); }
    };
    child.stdout.on("data", seen);
    child.stderr.on("data", seen);
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`API exited ${code}:\n${out.slice(-2000)}`)); });
  }).finally(() => child.kill());
  if (out.includes("FOUNDING SCHEMA FAILED")) throw new Error(out.slice(-2000));
}

export async function startHarness(name: string) {
  const dbName = `ml_test_${name}_${process.pid}`;
  const pg = requireFromDb("pg") as typeof import("pg");
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${dbName} WITH ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;

  const kit = path.join(dbDir, "node_modules/drizzle-kit/bin.cjs");
  const schema = execFileSync(process.execPath, [kit, "export", "--dialect", "postgresql", "--schema", "./src/schema/index.ts"], { cwd: dbDir, encoding: "utf8" });
  const fresh = new pg.Client({ connectionString: url.href });
  await fresh.connect();
  await fresh.query(schema);
  await fresh.end();
  await migrate(url.href);
  await migrate(url.href); // a second start must be harmless

  Object.assign(process.env, {
    DATABASE_URL: url.href, JWT_SECRET, STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    FRONTEND_URL: "https://app.example.test", RESEND_API_KEY: "",
  });
  const { setStripeClientForTests } = await import("../src/lib/stripeClient");
  const stripe = createFakeStripe();
  setStripeClientForTests(stripe.client);
  const { default: app } = await import("../src/app");
  const { pool } = await import("@workspace/db");
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;

  async function call(method: string, route: string, options: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) {
    const res = await fetch(base + route, {
      method,
      headers: {
        ...(options.body !== undefined || options.raw !== undefined ? { "content-type": "application/json" } : {}),
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...options.headers,
      },
      body: options.raw ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined),
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json, text, headers: res.headers };
  }

  let n = 0;
  /** An organization with its primary administrator, as registration would create it. */
  async function org(overrides: { ein?: string; comped?: boolean; status?: string; type?: string; createdDaysAgo?: number } = {}) {
    n++;
    const companyId = `co_${name}_${n}`;
    const userId = `u_${name}_${n}`;
    await pool.query(
      `INSERT INTO companies (id, company_code, name, ein, organization_type, subscription_status, is_active, is_comped, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,TRUE,$7, NOW() - make_interval(days => $8))`,
      [companyId, `T${name}${n}`.toUpperCase().slice(0, 12), `Test Org ${n}`, overrides.ein ?? `${10 + (n % 80)}-${String(1000000 + n)}`,
        overrides.type ?? "CHURCH", overrides.status ?? "TRIAL", overrides.comped ?? false, overrides.createdDaysAgo ?? 0],
    );
    await pool.query(
      `INSERT INTO users (id, company_id, user_id, name, email, password, role, is_active)
       VALUES ($1,$2,$3,'Admin',$4,'x','ADMIN',TRUE)`,
      [userId, companyId, `admin${n}`, `admin${n}@${name}.test`],
    );
    await pool.query(
      `INSERT INTO organization_users (id, user_id, company_id, role, is_primary, is_active) VALUES ($1 || '-m', $1, $2,'ADMIN',TRUE,TRUE)`,
      [userId, companyId],
    );
    const token = jwt.sign({ id: userId, userId: `admin${n}`, email: `admin${n}@${name}.test`, role: "ADMIN", companyId }, JWT_SECRET);
    return { companyId, userId, token };
  }

  async function platformAdmin() {
    const home = await org();
    await pool.query(`UPDATE users SET is_platform_admin = TRUE WHERE id = $1`, [home.userId]);
    return jwt.sign({ id: home.userId, userId: "platform", email: "platform@test", role: "ADMIN", companyId: home.companyId, isPlatformAdmin: true }, JWT_SECRET);
  }

  /** Delivers a signed event to the real webhook route. */
  let events = 0;
  async function webhook(type: string, object: unknown, options: { id?: string; secret?: string } = {}) {
    const payload = JSON.stringify({ id: options.id ?? `evt_${name}_${++events}`, object: "event", type, created: Math.floor(Date.now() / 1000), data: { object } });
    const signature = stripe.api.webhooks.generateTestHeaderString({ payload, secret: options.secret ?? WEBHOOK_SECRET });
    return call("POST", "/stripe/webhook", { raw: payload, headers: { "stripe-signature": signature } });
  }

  const sql = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as any[];

  async function stop() {
    server.close();
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  }

  return { stripe, call, org, platformAdmin, webhook, sql, pool, stop };
}

export type Harness = Awaited<ReturnType<typeof startHarness>>;
