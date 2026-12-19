/**
 * First-party marketing attribution. Only campaign parameters and the referring page are
 * kept: no IP address, no query strings from other sites, nothing from anyone's books.
 */
import { pool } from "@workspace/db";

const FIELDS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "ref"] as const;

export type Touch = Partial<Record<(typeof FIELDS)[number] | "referrer" | "at", string>>;

const clean = (v: unknown, max = 120): string | undefined => {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
  // An address in a campaign tag would put someone's email into reporting.
  return s && !s.includes("@") ? s : undefined;
};

export function cleanTouch(value: unknown): Touch | null {
  if (!value || typeof value !== "object") return null;
  const input = value as Record<string, unknown>;
  const touch: Touch = {};
  for (const field of FIELDS) {
    const v = clean(input[field]);
    if (v) touch[field] = v;
  }
  const referrer = clean(input.referrer, 300);
  if (referrer) {
    try {
      const url = new URL(referrer);
      if (url.protocol === "https:" || url.protocol === "http:") touch.referrer = `${url.hostname}${url.pathname}`.slice(0, 200);
    } catch {
      /* not a URL: leave it out */
    }
  }
  const at = clean(input.at, 30);
  if (at && !Number.isNaN(Date.parse(at))) touch.at = new Date(at).toISOString();
  return Object.keys(touch).some((k) => k !== "at") ? touch : null;
}

export const cleanVisitorId = (v: unknown): string | null =>
  typeof v === "string" && /^[A-Za-z0-9-]{8,64}$/.test(v) ? v : null;

/** Where a signup is credited: the latest campaign, else the first, else the referring site. */
export function acquisitionSource(first: Touch | null, last: Touch | null): string {
  const source = last?.utm_source ?? first?.utm_source;
  if (source) return source.toLowerCase();
  const partner = last?.ref ?? first?.ref;
  if (partner) return `ref:${partner.toLowerCase()}`;
  const referrer = last?.referrer ?? first?.referrer;
  return referrer ? referrer.split("/")[0]!.toLowerCase() : "direct or unknown";
}

export async function saveOrgAttribution(companyId: string, payload: unknown): Promise<void> {
  if (!payload || typeof payload !== "object") return;
  const p = payload as Record<string, unknown>;
  const first = cleanTouch(p.first);
  const last = cleanTouch(p.last);
  const visitorId = cleanVisitorId(p.visitorId);
  if (!first && !last && !visitorId) return;
  await pool.query(
    `INSERT INTO org_attribution (company_id, visitor_id, first_touch, last_touch) VALUES ($1,$2,$3,$4)
     ON CONFLICT (company_id) DO UPDATE SET
       last_touch = COALESCE(EXCLUDED.last_touch, org_attribution.last_touch), updated_at = NOW()`,
    [companyId, visitorId, first ? JSON.stringify(first) : null, last ? JSON.stringify(last) : null],
  );
}

export async function orgAttribution(companyId: string): Promise<{ first: Touch | null; last: Touch | null } | null> {
  const { rows } = await pool.query(`SELECT first_touch, last_touch FROM org_attribution WHERE company_id = $1`, [companyId]);
  return rows[0] ? { first: rows[0].first_touch, last: rows[0].last_touch } : null;
}
