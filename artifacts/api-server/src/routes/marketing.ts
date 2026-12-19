/** Public, unauthenticated marketing endpoints: visit counting, demo requests, unsubscribe. */
import express, { Router } from "express";
import rateLimit from "express-rate-limit";
import { pool } from "@workspace/db";
import { cleanTouch, cleanVisitorId } from "../lib/attribution";
import { readUnsubscribeToken } from "../lib/notifications";
import { isEmailConfigured, sendEmail } from "../lib/email";

const router = Router();

const visitLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false });
const demoLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false,
  message: { error: "Too many requests. Please try again later." },
});

const PAGES = new Set(["home", "pricing", "founding50", "features", "about", "security", "compare"]);

router.post("/visit", visitLimiter, async (req, res) => {
  const visitorId = cleanVisitorId(req.body?.visitorId);
  const page = String(req.body?.page ?? "");
  if (!visitorId || !PAGES.has(page)) return void res.status(400).json({ error: "Invalid visit" });
  try {
    const touch = cleanTouch(req.body?.touch);
    await pool.query(
      `INSERT INTO marketing_visits (visitor_id, page, touch) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
      [visitorId, page, touch ? JSON.stringify(touch) : null],
    );
  } catch (err: any) {
    console.error("Visit tracking error:", err.message);
  }
  res.status(204).end();
});

const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

router.post("/demo", demoLimiter, async (req, res) => {
  // A field people never see; only a form-filling bot puts something in it.
  if (text(req.body?.website, 200)) return void res.json({ ok: true });
  const lead = {
    name: text(req.body?.name, 120),
    email: text(req.body?.email, 200),
    organization: text(req.body?.organization, 200),
    organizationType: text(req.body?.organizationType, 40),
    message: text(req.body?.message, 2000),
    interest: text(req.body?.interest, 40),
  };
  if (!lead.name || !lead.organization || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lead.email)) {
    return void res.status(400).json({ error: "Please give your name, organization and a valid email." });
  }
  try {
    const touch = cleanTouch(req.body?.touch);
    await pool.query(
      `INSERT INTO sales_leads (name, email, organization, organization_type, message, interest, touch)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [lead.name, lead.email, lead.organization, lead.organizationType || null, lead.message || null,
        lead.interest || null, touch ? JSON.stringify(touch) : null],
    );
    const salesInbox = process.env.SALES_EMAIL;
    if (salesInbox && isEmailConfigured()) {
      const rows = Object.entries(lead).map(([k, v]) => `<p><strong>${k}</strong>: ${escapeHtml(v)}</p>`).join("");
      // The request is already saved, so a mail problem must not lose it or fail the form.
      sendEmail(salesInbox, `Demo request from ${lead.organization}`, rows)
        .catch((err) => console.error("Demo request email failed:", err.message));
    }
    res.json({ ok: true });
  } catch (err: any) {
    console.error("Demo request error:", err.message);
    res.status(500).json({ error: "We couldn't save your request. Please try again." });
  }
});

const page = (body: string) =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MissionLedger email</title><body style="font-family:sans-serif;max-width:420px;margin:64px auto;padding:0 24px;color:#1a1a2e">${body}`;

// Opening the link only asks: mail scanners follow links, so only the button unsubscribes.
router.get("/unsubscribe", (req, res) => {
  const token = String(req.query.token ?? "");
  if (!readUnsubscribeToken(token)) return void res.status(400).send(page("<p>That unsubscribe link isn't valid.</p>"));
  res.send(page(
    `<h1 style="font-size:20px">Stop announcement emails?</h1><p>You'll still receive messages about your account and billing.</p><form method="post" action="unsubscribe"><input type="hidden" name="token" value="${escapeHtml(token)}"><button style="background:#1b3a6b;color:#fff;border:0;border-radius:6px;padding:10px 18px">Unsubscribe</button></form>`,
  ));
});

router.post("/unsubscribe", express.urlencoded({ extended: false, limit: "4kb" }), async (req, res) => {
  const companyId = readUnsubscribeToken(String(req.body?.token ?? ""));
  if (!companyId) return void res.status(400).send(page("<p>That unsubscribe link isn't valid.</p>"));
  await pool.query(`UPDATE companies SET marketing_opt_out = TRUE WHERE id = $1`, [companyId]);
  res.send(page("<p>Done. You won't get announcement emails from us.</p>"));
});

export default router;
