import { pool } from "@workspace/db";
import { FOUNDING } from "@workspace/pricing";

/**
 * Tables for the Founding 50 program. Run by ensureSchema() at startup, which is the only
 * way the production schema changes. Every statement is additive and safe to repeat.
 *
 * company_id is deliberately not a foreign key: membership numbers and the audit history
 * must outlive an organization that is removed, or a used spot would come back.
 */
const STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS founding_campaigns (
     id            TEXT PRIMARY KEY,
     name          TEXT NOT NULL,
     capacity      INTEGER NOT NULL DEFAULT 50 CHECK (capacity BETWEEN 0 AND 50),
     status        TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','ACTIVE','PAUSED','CLOSED')),
     activated_at  TIMESTAMPTZ,
     closed_at     TIMESTAMPTZ,
     created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  // Starts switched off. A platform admin activates it once Stripe has been provisioned.
  `INSERT INTO founding_campaigns (id, name, capacity)
   VALUES ('${FOUNDING.campaignId}', '${FOUNDING.name}', ${FOUNDING.capacity})
   ON CONFLICT (id) DO NOTHING`,
  `CREATE TABLE IF NOT EXISTS founding_memberships (
     id                         TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
     campaign_id                TEXT NOT NULL REFERENCES founding_campaigns(id),
     company_id                 TEXT NOT NULL,
     member_number              INTEGER CHECK (member_number BETWEEN 1 AND 50),
     status                     TEXT NOT NULL CHECK (status IN
                                  ('RESERVED','RELEASED','ACTIVE','PAST_DUE','CANCELLED','REFUNDED','COMPLETED')),
     plan                       TEXT NOT NULL CHECK (plan IN ('starter','professional','enterprise')),
     billing_interval           TEXT NOT NULL CHECK (billing_interval IN ('month','year')),
     standard_price_cents       INTEGER NOT NULL CHECK (standard_price_cents > 0),
     founding_price_cents       INTEGER NOT NULL CHECK (founding_price_cents > 0),
     ein_digits                 TEXT,
     stripe_customer_id         TEXT,
     stripe_subscription_id     TEXT,
     stripe_checkout_session_id TEXT,
     reservation_expires_at     TIMESTAMPTZ,
     enrolled_at                TIMESTAMPTZ,
     first_payment_at           TIMESTAMPTZ,
     discount_ends_at           TIMESTAMPTZ,
     current_period_end         TIMESTAMPTZ,
     cancel_at_period_end       BOOLEAN NOT NULL DEFAULT FALSE,
     cancelled_at               TIMESTAMPTZ,
     last_payment_failed_at     TIMESTAMPTZ,
     discount_granted_cents     INTEGER NOT NULL DEFAULT 0,
     attribution                JSONB,
     acquisition_source         TEXT,
     created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     -- A number exists exactly when a spot has been used.
     CHECK ((status IN ('RESERVED','RELEASED')) = (member_number IS NULL))
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS founding_memberships_company
     ON founding_memberships (campaign_id, company_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS founding_memberships_number
     ON founding_memberships (campaign_id, member_number) WHERE member_number IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS founding_memberships_ein
     ON founding_memberships (campaign_id, ein_digits) WHERE member_number IS NOT NULL AND ein_digits IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS founding_memberships_subscription
     ON founding_memberships (stripe_subscription_id) WHERE stripe_subscription_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS founding_memberships_session
     ON founding_memberships (stripe_checkout_session_id) WHERE stripe_checkout_session_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS founding_memberships_status ON founding_memberships (campaign_id, status)`,
  `CREATE TABLE IF NOT EXISTS founding_audit_log (
     id             BIGSERIAL PRIMARY KEY,
     campaign_id    TEXT NOT NULL,
     company_id     TEXT,
     membership_id  TEXT,
     action         TEXT NOT NULL,
     actor_type     TEXT NOT NULL CHECK (actor_type IN ('SYSTEM','STRIPE','ORG_ADMIN','PLATFORM_ADMIN')),
     actor_id       TEXT,
     details        JSONB,
     created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS founding_audit_company ON founding_audit_log (company_id, id)`,
  `CREATE OR REPLACE FUNCTION founding_audit_is_append_only() RETURNS trigger AS $$
   BEGIN
     RAISE EXCEPTION 'founding_audit_log is append-only';
   END $$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS founding_audit_no_change ON founding_audit_log`,
  `CREATE TRIGGER founding_audit_no_change BEFORE UPDATE OR DELETE ON founding_audit_log
     FOR EACH ROW EXECUTE FUNCTION founding_audit_is_append_only()`,
  `DROP TRIGGER IF EXISTS founding_audit_no_truncate ON founding_audit_log`,
  `CREATE TRIGGER founding_audit_no_truncate BEFORE TRUNCATE ON founding_audit_log
     FOR EACH STATEMENT EXECUTE FUNCTION founding_audit_is_append_only()`,
  `CREATE TABLE IF NOT EXISTS stripe_webhook_events (
     id            TEXT PRIMARY KEY,
     type          TEXT NOT NULL,
     received_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     processed_at  TIMESTAMPTZ,
     last_error    TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS email_outbox (
     id           BIGSERIAL PRIMARY KEY,
     dedupe_key   TEXT NOT NULL UNIQUE,
     company_id   TEXT,
     kind         TEXT NOT NULL,
     data         JSONB NOT NULL DEFAULT '{}'::jsonb,
     status       TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','SENDING','SENT','FAILED','SKIPPED')),
     attempts     INTEGER NOT NULL DEFAULT 0,
     last_error   TEXT,
     created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     claimed_at   TIMESTAMPTZ,
     sent_at      TIMESTAMPTZ
   )`,
  `CREATE INDEX IF NOT EXISTS email_outbox_pending ON email_outbox (status, created_at)`,
  `CREATE TABLE IF NOT EXISTS org_attribution (
     company_id   TEXT PRIMARY KEY,
     visitor_id   TEXT,
     first_touch  JSONB,
     last_touch   JSONB,
     created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE TABLE IF NOT EXISTS marketing_visits (
     visitor_id   TEXT NOT NULL,
     page         TEXT NOT NULL,
     day          DATE NOT NULL DEFAULT CURRENT_DATE,
     touch        JSONB,
     created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     PRIMARY KEY (visitor_id, page, day)
   )`,
  `CREATE TABLE IF NOT EXISTS sales_leads (
     id                 BIGSERIAL PRIMARY KEY,
     name               TEXT NOT NULL,
     email              TEXT NOT NULL,
     organization       TEXT NOT NULL,
     organization_type  TEXT,
     message            TEXT,
     interest           TEXT,
     touch              JSONB,
     created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS marketing_opt_out BOOLEAN NOT NULL DEFAULT FALSE`,
];

export async function ensureFoundingSchema(): Promise<void> {
  for (const statement of STATEMENTS) await pool.query(statement);
}
