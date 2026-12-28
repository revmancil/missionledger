/** Payroll from Gusto: connect, choose accounts, and record each payroll (Enterprise, finance access). */
import crypto from "node:crypto";
import { Router, type Request, type Response } from "express";
import { pool } from "@workspace/db";
import { requireAuth, requireAdmin, type AuthUser } from "../lib/auth";
import { requireEnterprise, requireFinanceAccess } from "../lib/entitlements";
import { logAudit } from "../lib/audit";
import { postSimpleJournalEntry } from "../lib/postJournalEntry";
import {
  GustoError, authorizeUrl, completeConnection, getPayroll, gustoConfig, listPayrolls, revokeAccess, type GustoConfig,
} from "../lib/gusto";
import { LINES, PayrollMismatch, cents, entryLines, payrollAmounts, wageAccount, type AccountMap } from "../lib/gustoPayroll";

const router = Router();
router.use(requireAuth, requireAdmin, requireFinanceAccess, requireEnterprise);

const userOf = (req: Request<any>) => (req as any).user as AuthUser;

function fail(res: Response, err: unknown, what: string): void {
  if (err instanceof GustoError) return void res.status(err.status).json({ error: err.message });
  if (err instanceof PayrollMismatch) return void res.status(422).json({ error: `${err.message} Nothing was recorded.` });
  console.error(`[gusto] ${what} failed:`, (err as Error).message);
  res.status(500).json({ error: "Internal server error" });
}

function configured(): GustoConfig {
  const config = gustoConfig();
  if (!config) throw new GustoError("The Gusto connection isn't set up on this server yet.", 503);
  return config;
}

const isDay = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
const day = (date: Date) => date.toISOString().slice(0, 10);
const daysFromNow = (n: number) => day(new Date(Date.now() + n * 86_400_000));

async function connection(companyId: string) {
  const { rows } = await pool.query(
    `SELECT gusto_company_name AS "companyName", refresh_token IS NOT NULL AS connected, access_token,
            to_char(post_from, 'YYYY-MM-DD') AS "postFrom", fund_id AS "fundId"
       FROM gusto_connections WHERE company_id = $1`,
    [companyId],
  );
  return rows[0] as { companyName: string | null; connected: boolean; access_token: string | null; postFrom: string | null; fundId: string | null } | undefined;
}

async function accountMap(companyId: string): Promise<AccountMap> {
  const { rows } = await pool.query(`SELECT line_key, account_id FROM gusto_account_map WHERE company_id = $1`, [companyId]);
  return new Map(rows.map((r) => [r.line_key as string, r.account_id as string]));
}

/** Expense accounts take what payroll costs; liability accounts hold what is still to be paid. */
async function usableAccounts(companyId: string) {
  const { rows } = await pool.query(
    `SELECT id::text AS id, code, name, coa_type::text AS type FROM chart_of_accounts
      WHERE company_id = $1 AND COALESCE(is_active, TRUE) AND coa_type::text IN ('EXPENSE', 'LIABILITY')
      ORDER BY code`,
    [companyId],
  );
  return rows as { id: string; code: string; name: string; type: "EXPENSE" | "LIABILITY" }[];
}

/** Payrolls already in the books. An entry that was voided or deleted no longer counts. */
async function recorded(companyId: string): Promise<Map<string, string>> {
  const { rows } = await pool.query(
    `SELECT p.payroll_uuid AS id, j.entry_number AS entry
       FROM gusto_payroll_posts p
       JOIN journal_entries j ON j.id::text = p.journal_entry_id AND j.company_id::text = p.company_id
      WHERE p.company_id = $1 AND j.status::text <> 'VOID'`,
    [companyId],
  );
  return new Map(rows.map((r) => [r.id as string, r.entry as string]));
}

router.get("/status", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const config = gustoConfig();
    const current = await connection(companyId);
    res.json({
      configured: !!config,
      demo: config?.demo ?? false,
      connected: !!current?.connected,
      companyName: current?.companyName ?? null,
      postFrom: current?.postFrom ?? null,
      fundId: current?.fundId ?? null,
      accounts: await usableAccounts(companyId),
      funds: (await pool.query(`SELECT id::text AS id, name FROM funds WHERE company_id = $1 ORDER BY name`, [companyId])).rows,
    });
  } catch (err) { fail(res, err, "status"); }
});

router.post("/connect", async (req, res) => {
  try {
    const { companyId, id } = userOf(req);
    const config = configured();
    const state = `${id}.${crypto.randomBytes(24).toString("base64url")}`;
    await pool.query(
      `INSERT INTO gusto_connections (company_id, oauth_state, oauth_state_expires)
       VALUES ($1, $2, NOW() + INTERVAL '15 minutes')
       ON CONFLICT (company_id) DO UPDATE SET oauth_state = $2, oauth_state_expires = NOW() + INTERVAL '15 minutes'`,
      [companyId, state],
    );
    res.json({ url: authorizeUrl(config, state) });
  } catch (err) { fail(res, err, "connect"); }
});

/** Gusto sends the person back to the app with a code; the page hands it here. */
router.post("/callback", async (req, res) => {
  try {
    const user = userOf(req);
    const { companyId } = user;
    const config = configured();
    const code = String(req.body?.code ?? "");
    const state = String(req.body?.state ?? "");
    // The state must be one this same person started for this same organization.
    const { rows } = await pool.query(
      `UPDATE gusto_connections SET oauth_state = NULL
        WHERE company_id = $1 AND oauth_state = $2 AND oauth_state_expires > NOW() RETURNING 1`,
      [companyId, state],
    );
    if (!code || !state.startsWith(`${user.id}.`) || !rows.length) {
      throw new GustoError("That Gusto sign-in has expired. Start the connection again.", 400);
    }
    await completeConnection(config, companyId, user.email ?? user.id, code);
    logAudit({
      req, companyId, userId: user.id, userEmail: user.email, userName: user.name, action: "UPDATE",
      entityType: "TRANSACTION", entityId: null, description: "Connected Gusto payroll",
    });
    res.json({ success: true });
  } catch (err) { fail(res, err, "callback"); }
});

router.delete("/connection", async (req, res) => {
  try {
    const user = userOf(req);
    const { companyId } = user;
    const current = await connection(companyId);
    const config = gustoConfig();
    if (config && current?.access_token) await revokeAccess(config, current.access_token);
    // Accounts chosen and payrolls already recorded are kept for a later reconnection.
    await pool.query(
      `UPDATE gusto_connections SET access_token = NULL, refresh_token = NULL, token_expires_at = NULL,
              gusto_company_uuid = NULL, gusto_company_name = NULL, oauth_state = NULL
        WHERE company_id = $1`,
      [companyId],
    );
    logAudit({
      req, companyId, userId: user.id, userEmail: user.email, userName: user.name, action: "UPDATE",
      entityType: "TRANSACTION", entityId: null, description: "Disconnected Gusto payroll",
    });
    res.json({ success: true });
  } catch (err) { fail(res, err, "disconnect"); }
});

router.put("/settings", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const { postFrom, fundId, accounts } = req.body ?? {};
    if (!(await connection(companyId))) throw new GustoError("Gusto isn't connected.", 409);

    if (postFrom !== undefined) {
      if (!isDay(postFrom)) throw new GustoError("Enter a real calendar date.", 400);
      await pool.query(`UPDATE gusto_connections SET post_from = $2 WHERE company_id = $1`, [companyId, postFrom]);
    }
    if (fundId !== undefined) {
      if (fundId) {
        const { rows } = await pool.query(`SELECT 1 FROM funds WHERE company_id = $1 AND id::text = $2`, [companyId, fundId]);
        if (!rows.length) throw new GustoError("That fund wasn't found.", 400);
      }
      await pool.query(`UPDATE gusto_connections SET fund_id = $2 WHERE company_id = $1`, [companyId, fundId || null]);
    }
    if (accounts !== undefined) {
      const usable = new Map((await usableAccounts(companyId)).map((a) => [a.id, a]));
      const debitKeys = new Set<string>(LINES.filter((l) => l.side === "debit").map((l) => l.key));
      const creditKeys = new Set<string>(LINES.filter((l) => l.side === "credit").map((l) => l.key));
      for (const [key, value] of Object.entries(accounts as Record<string, unknown>)) {
        const debit = debitKeys.has(key) || /^(earning|employee):.{1,120}$/.test(key);
        if (!debit && !creditKeys.has(key)) throw new GustoError("That isn't a payroll line.", 400);
        if (!value) {
          await pool.query(`DELETE FROM gusto_account_map WHERE company_id = $1 AND line_key = $2`, [companyId, key]);
          continue;
        }
        const account = usable.get(String(value));
        if (!account || account.type !== (debit ? "EXPENSE" : "LIABILITY")) {
          throw new GustoError(debit ? "Choose an expense account." : "Choose a liability account, such as Payroll Clearing.", 400);
        }
        await pool.query(
          `INSERT INTO gusto_account_map (company_id, line_key, account_id) VALUES ($1, $2, $3)
           ON CONFLICT (company_id, line_key) DO UPDATE SET account_id = $3`,
          [companyId, key, account.id],
        );
      }
    }
    res.json({ success: true });
  } catch (err) { fail(res, err, "settings"); }
});

router.get("/payrolls", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const config = configured();
    const current = await connection(companyId);
    // Gusto allows at most a year between the two dates.
    const rows = await listPayrolls(config, companyId, daysFromNow(-300), daysFromNow(60));
    const done = await recorded(companyId);
    res.json({
      payrolls: rows
        .filter((p) => !p.external)
        .map((p) => {
          const id = String(p.payroll_uuid ?? p.uuid);
          return {
            id,
            checkDate: p.check_date as string,
            periodStart: p.pay_period?.start_date ?? null,
            periodEnd: p.pay_period?.end_date ?? null,
            offCycle: !!p.off_cycle,
            gross: cents(p.totals?.gross_pay) / 100,
            employerTaxes: cents(p.totals?.employer_taxes) / 100,
            netPay: cents(p.totals?.net_pay) / 100,
            entry: done.get(id) ?? null,
            beforeStart: !current?.postFrom || p.check_date < current.postFrom,
          };
        })
        .sort((a, b) => b.checkDate.localeCompare(a.checkDate)),
    });
  } catch (err) { fail(res, err, "payrolls"); }
});

router.get("/payrolls/:id", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const payroll = await getPayroll(configured(), companyId, req.params.id);
    const amounts = payrollAmounts(payroll);
    const map = await accountMap(companyId);
    const { lines, missing } = entryLines(amounts, map);

    const group = (keyOf: (w: (typeof amounts.wages)[number]) => [string, string]) => {
      const groups = new Map<string, { key: string; label: string; cents: number }>();
      for (const part of amounts.wages) {
        const [key, label] = keyOf(part);
        const row = groups.get(key) ?? { key, label, cents: 0 };
        row.cents += part.cents;
        groups.set(key, row);
      }
      return [...groups.values()].map((g) => ({ key: g.key, label: g.label, amount: g.cents / 100, accountId: map.get(g.key) ?? null }));
    };

    res.json({
      lines: LINES.map((l) => ({ key: l.key, label: l.label, side: l.side, amount: l.of(amounts) / 100, accountId: map.get(l.key) ?? null }))
        .filter((l) => l.amount !== 0),
      byPayType: group((w) => [`earning:${w.earning}`, w.earning]),
      byPerson: group((w) => [`employee:${w.employeeId}`, w.employeeName]),
      // Wages need no default account when every part has its own.
      missing: missing.filter((label) => label !== "Wages" || amounts.wages.some((w) => !wageAccount(map, w))),
      entry: lines,
    });
  } catch (err) { fail(res, err, "payroll"); }
});

router.post("/payrolls/:id/record", async (req, res) => {
  try {
    const user = userOf(req);
    const { companyId } = user;
    const config = configured();
    const current = await connection(companyId);
    if (!current?.connected) throw new GustoError("Gusto isn't connected.", 409);
    if (!current.postFrom) throw new GustoError("First choose the date to start recording payrolls from.", 400);

    const payroll = await getPayroll(config, companyId, req.params.id);
    const checkDate = String(payroll?.check_date ?? "");
    if (!payroll?.processed || payroll.external || !isDay(checkDate)) {
      throw new GustoError("Only payrolls Gusto has processed can be recorded.", 400);
    }
    if (checkDate < current.postFrom) throw new GustoError("That payroll was paid before the start date.", 400);
    const { rows: company } = await pool.query(
      `SELECT to_char(closed_until, 'YYYY-MM-DD') AS closed FROM companies WHERE id = $1`,
      [companyId],
    );
    if (company[0]?.closed && checkDate <= company[0].closed) {
      throw new GustoError("That pay date is in a closed period.", 409);
    }

    const { lines, missing } = entryLines(payrollAmounts(payroll), await accountMap(companyId));
    if (missing.length) throw new GustoError(`Choose an account for: ${missing.join(", ")}.`, 400);
    const known = new Set((await usableAccounts(companyId)).map((a) => a.id));
    if (lines.some((l) => !known.has(l.accountId))) throw new GustoError("One of the chosen accounts is no longer active.", 400);
    if (!lines.length) throw new GustoError("This payroll has no amounts to record.", 400);

    // Claim the payroll first, so two clicks can't record it twice. A claim with no entry behind it
    // (voided, deleted, or left by a crash) is cleared.
    await pool.query(
      `DELETE FROM gusto_payroll_posts p WHERE p.company_id = $1 AND p.payroll_uuid = $2
          AND (p.journal_entry_id IS NOT NULL OR p.posted_at < NOW() - INTERVAL '5 minutes')
          AND NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.id::text = p.journal_entry_id AND j.status::text <> 'VOID')`,
      [companyId, req.params.id],
    );
    const claim = crypto.randomUUID();
    const { rows: claimed } = await pool.query(
      `INSERT INTO gusto_payroll_posts (id, company_id, payroll_uuid, check_date, posted_by)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (company_id, payroll_uuid) DO NOTHING RETURNING 1`,
      [claim, companyId, req.params.id, checkDate, user.email ?? user.id],
    );
    if (!claimed.length) throw new GustoError("That payroll has already been recorded.", 409);

    const us = (d: string) => `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`;
    const period = payroll.pay_period;
    let entry: { id: string; entryNumber: string };
    try {
      entry = await postSimpleJournalEntry(companyId, {
        date: new Date(`${checkDate}T12:00:00Z`),
        description: `Gusto payroll paid ${us(checkDate)}${period?.start_date ? ` (${us(period.start_date)} to ${us(period.end_date)})` : ""}`,
        referenceNumber: "GUSTO",
        createdBy: user.email,
        lines: lines.map((l) => ({ ...l, fundId: current.fundId })),
      });
    } catch (err) {
      await pool.query(`DELETE FROM gusto_payroll_posts WHERE id = $1`, [claim]);
      throw err;
    }
    await pool.query(`UPDATE gusto_payroll_posts SET journal_entry_id = $2 WHERE id = $1`, [claim, entry.id]);
    logAudit({
      req, companyId, userId: user.id, userEmail: user.email, userName: user.name, action: "CREATE",
      entityType: "TRANSACTION", entityId: entry.id, description: `Recorded the Gusto payroll paid ${us(checkDate)} as ${entry.entryNumber}`,
    });
    res.status(201).json({ entry: entry.entryNumber });
  } catch (err) { fail(res, err, "record"); }
});

export default router;
