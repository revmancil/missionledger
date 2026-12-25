import { Router, type Request, type Response } from "express";
import { pool } from "@workspace/db";
import { requireAuth, requireAdmin, type AuthUser } from "../lib/auth";
import { requireEnterprise, requireFinanceAccess } from "../lib/entitlements";
import { logAudit } from "../lib/audit";
import { recomputeBankBalanceFromTransactions } from "../lib/bankBalance";
import historyImportRouter from "./history-import";
import { ImportFileError, decodeUpload, readTable } from "../lib/qboFiles";
import {
  isValidCode,
  parseAccountList,
  parseVendorList,
  planAccounts,
  planVendors,
  type AccountPlanRow,
  type CoaType,
  type ExistingAccount,
} from "../lib/qboLists";

/**
 * Bringing a QuickBooks Online company's lists and history into MissionLedger.
 * Enterprise feature; finance access required (it writes to the books).
 *
 * Every step is "preview, then confirm": the preview changes nothing, and the confirm step reads
 * the file again on the server, so the browser never gets to say what the file contained.
 * Everything a step creates is recorded against a batch, so it can be undone.
 */

const router = Router();
router.use(requireAuth, requireAdmin, requireFinanceAccess, requireEnterprise);

const userOf = (req: Request<any>) => (req as any).user as AuthUser;

router.use("/history", historyImportRouter);

/** Turns file problems into a plain message for the screen and anything unexpected into a 500. */
function fail(res: Response, err: unknown, what: string): void {
  if (err instanceof ImportFileError) return void res.status(400).json({ error: err.message });
  // The list parsers throw ordinary Errors with a readable message for "this isn't the right file".
  if (err instanceof Error && (err as { userFacing?: boolean }).userFacing) return void res.status(400).json({ error: err.message });
  console.error(`[qbo-import] ${what}:`, err);
  res.status(500).json({ error: "Internal server error" });
}

async function readUploadedTable(req: Request<any>) {
  return readTable(decodeUpload(req.body?.fileBase64));
}

/** Parser errors ("this isn't an Account List") are meant for the person; mark them so fail() shows them. */
function userFacing<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof Error && !(err instanceof ImportFileError)) (err as { userFacing?: boolean }).userFacing = true;
    throw err;
  }
}

/** Which account each QuickBooks account was matched or created as in an earlier import. */
async function loadRememberedMap(companyId: string): Promise<Map<string, string>> {
  const { rows } = await pool.query(`SELECT qbo_key, account_id FROM qbo_account_map WHERE company_id = $1`, [companyId]);
  return new Map(rows.map((r) => [r.qbo_key as string, r.account_id as string]));
}

async function loadExistingAccounts(companyId: string): Promise<ExistingAccount[]> {
  const { rows } = await pool.query(
    `SELECT id, code, name, coa_type AS type FROM chart_of_accounts WHERE company_id = $1 AND is_active = true ORDER BY code`,
    [companyId],
  );
  return rows as ExistingAccount[];
}

function audit(req: Request<any>, entityType: "ACCOUNT" | "VENDOR", entityId: string | null, description: string): void {
  const u = userOf(req);
  logAudit({
    req, companyId: u.companyId, userId: u.id, userEmail: u.email, userName: u.name,
    action: "CREATE", entityType, entityId, description,
  });
}

// ─── Chart of accounts ──────────────────────────────────────────────────────────────────

router.post("/accounts/preview", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const table = await readUploadedTable(req);
    const { accounts, warnings } = userFacing(() => parseAccountList(table));
    const existing = await loadExistingAccounts(companyId);
    const plan = planAccounts(accounts, existing, await loadRememberedMap(companyId));
    res.json({ rows: plan.rows, warnings: [...warnings, ...plan.warnings], existing });
  } catch (err) {
    fail(res, err, "accounts preview");
  }
});

interface AccountChoice { action?: unknown; matchId?: unknown; code?: unknown }

router.post("/accounts/commit", async (req, res) => {
  const client = await pool.connect();
  try {
    const user = userOf(req);
    const { companyId } = user;
    const table = await readUploadedTable(req);
    const { accounts } = userFacing(() => parseAccountList(table));
    const existing = await loadExistingAccounts(companyId);
    const { rows: plan } = planAccounts(accounts, existing, await loadRememberedMap(companyId));
    const choices: Record<string, AccountChoice> =
      req.body?.choices && typeof req.body.choices === "object" ? req.body.choices : {};
    const existingById = new Map(existing.map((a) => [a.id, a]));

    // Settle what happens to each row, starting from the plan and applying the person's changes.
    const final: AccountPlanRow[] = [];
    const usedCodes = new Set(existing.map((a) => a.code));
    for (const base of plan) {
      const c = choices[base.key] ?? {};
      const action = c.action === "MATCH" || c.action === "CREATE" || c.action === "SKIP" ? c.action : base.action;
      const row: AccountPlanRow = { ...base, action };
      if (!row.type && action !== "SKIP") {
        return void res.status(400).json({ error: `"${row.fullName}" has a type we don't recognize, so it can only be skipped.` });
      }
      if (action === "MATCH") {
        const matchId = typeof c.matchId === "string" ? c.matchId : base.matchId;
        const target = matchId ? existingById.get(matchId) : undefined;
        if (!target) return void res.status(400).json({ error: `Choose which existing account "${row.fullName}" should use.` });
        if (target.type !== row.type) {
          return void res.status(400).json({ error: `"${row.fullName}" can't use "${target.name}": they are different kinds of accounts.` });
        }
        row.matchId = target.id;
        row.code = null;
      } else if (action === "CREATE") {
        const code = (typeof c.code === "string" ? c.code : base.code ?? "").trim();
        if (!isValidCode(code)) {
          return void res.status(400).json({ error: `"${code || "(blank)"}" isn't a usable account number for "${row.fullName}". Use letters, numbers, dots or dashes (20 characters at most).` });
        }
        if (usedCodes.has(code)) {
          return void res.status(400).json({ error: `Account number ${code} is used more than once (or already exists). Change it for "${row.fullName}".` });
        }
        usedCodes.add(code);
        row.code = code;
        row.matchId = null;
      }
      final.push(row);
    }

    const created: Array<{ id: string; code: string; name: string }> = [];
    const resolvedId = new Map<string, string>(); // plan key -> account id (matched or created)
    const mapRows: Array<{ key: string; accountId: string }> = [];

    await client.query("BEGIN");
    // Serialize imports for this company so two people can't both create the same account.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 77))", [companyId]);

    // Parents before children, so a child can point at the parent that was just made.
    const depth = (r: AccountPlanRow) => r.fullName.split(":").length;
    for (const row of [...final].sort((a, b) => depth(a) - depth(b))) {
      if (row.action === "SKIP") continue;
      if (row.action === "MATCH") {
        resolvedId.set(row.key, row.matchId!);
        mapRows.push({ key: row.key, accountId: row.matchId! });
        continue;
      }
      const parentId = row.parentKey ? resolvedId.get(row.parentKey) ?? null : null;
      // A parent has to be the same kind of account; otherwise leave this one at the top level.
      let parent: string | null = null;
      if (parentId) {
        const parentRow = final.find((r) => r.key === row.parentKey);
        if (parentRow?.type === row.type) parent = parentId;
      }
      const { rows: ins } = await client.query(
        `INSERT INTO chart_of_accounts (id, company_id, code, name, coa_type, description, is_system, is_active, parent_id, sort_order)
         VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, false, true, $6, 0) RETURNING id`,
        [companyId, row.code, row.name.slice(0, 200), row.type as CoaType, accounts.find((a) => a.key === row.key)?.description ?? null, parent],
      );
      const id = ins[0].id as string;
      resolvedId.set(row.key, id);
      mapRows.push({ key: row.key, accountId: id });
      created.push({ id, code: row.code!, name: row.name });
    }

    for (const m of mapRows) {
      await client.query(
        `INSERT INTO qbo_account_map (company_id, qbo_key, account_id) VALUES ($1, $2, $3)
         ON CONFLICT (company_id, qbo_key) DO UPDATE SET account_id = EXCLUDED.account_id`,
        [companyId, m.key, m.accountId],
      );
    }

    const summary = {
      created: created.length,
      matched: final.filter((r) => r.action === "MATCH").length,
      skipped: final.filter((r) => r.action === "SKIP").length,
    };
    const { rows: b } = await client.query(
      `INSERT INTO qbo_import_batches (id, company_id, kind, file_name, summary, created_by)
       VALUES (gen_random_uuid()::text, $1, 'ACCOUNTS', $2, $3, $4) RETURNING id`,
      [companyId, String(req.body?.fileName ?? "").slice(0, 200) || null, JSON.stringify(summary), user.email ?? user.id],
    );
    const batchId = b[0].id as string;
    for (const a of created) {
      await client.query(
        `INSERT INTO qbo_import_items (batch_id, company_id, entity_type, entity_id) VALUES ($1, $2, 'ACCOUNT', $3)`,
        [batchId, companyId, a.id],
      );
    }
    await client.query("COMMIT");

    audit(req, "ACCOUNT", batchId, `QuickBooks import: added ${summary.created} accounts, matched ${summary.matched} to existing ones`);
    res.status(201).json({ batchId, ...summary });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    fail(res, err, "accounts commit");
  } finally {
    client.release();
  }
});

// ─── Vendors ────────────────────────────────────────────────────────────────────────────

async function loadExistingVendors(companyId: string) {
  const { rows } = await pool.query(`SELECT id, name FROM vendors WHERE company_id = $1`, [companyId]);
  return rows as Array<{ id: string; name: string }>;
}

router.post("/vendors/preview", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const table = await readUploadedTable(req);
    const { vendors, warnings } = userFacing(() => parseVendorList(table));
    const rows = planVendors(vendors, await loadExistingVendors(companyId));
    res.json({ rows, warnings });
  } catch (err) {
    fail(res, err, "vendors preview");
  }
});

router.post("/vendors/commit", async (req, res) => {
  const client = await pool.connect();
  try {
    const user = userOf(req);
    const { companyId } = user;
    const table = await readUploadedTable(req);
    const { vendors } = userFacing(() => parseVendorList(table));
    const exclude = new Set<string>(Array.isArray(req.body?.exclude) ? req.body.exclude.filter((k: unknown) => typeof k === "string") : []);

    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 77))", [companyId]);
    // Decide against what exists now (inside the lock), not what the preview saw.
    const plan = planVendors(vendors, (await client.query(`SELECT id, name FROM vendors WHERE company_id = $1`, [companyId])).rows);
    const toCreate = plan.filter((v) => v.action === "CREATE" && !exclude.has(v.key));

    const { rows: b } = await client.query(
      `INSERT INTO qbo_import_batches (id, company_id, kind, file_name, summary, created_by)
       VALUES (gen_random_uuid()::text, $1, 'VENDORS', $2, '{}', $3) RETURNING id`,
      [companyId, String(req.body?.fileName ?? "").slice(0, 200) || null, user.email ?? user.id],
    );
    const batchId = b[0].id as string;
    for (const v of toCreate) {
      const { rows: ins } = await client.query(
        `INSERT INTO vendors (id, company_id, name, email, phone, address, is_active)
         VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, true) RETURNING id`,
        [companyId, v.name, v.email, v.phone, v.address],
      );
      await client.query(
        `INSERT INTO qbo_import_items (batch_id, company_id, entity_type, entity_id) VALUES ($1, $2, 'VENDOR', $3)`,
        [batchId, companyId, ins[0].id],
      );
    }
    const summary = {
      created: toCreate.length,
      alreadyHere: plan.filter((v) => v.action === "EXISTS").length,
      leftOut: plan.filter((v) => v.action === "CREATE" && exclude.has(v.key)).length,
    };
    await client.query(`UPDATE qbo_import_batches SET summary = $2 WHERE id = $1`, [batchId, JSON.stringify(summary)]);
    await client.query("COMMIT");

    audit(req, "VENDOR", batchId, `QuickBooks import: added ${summary.created} vendors`);
    res.status(201).json({ batchId, ...summary });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    fail(res, err, "vendors commit");
  } finally {
    client.release();
  }
});

// ─── Batches and undo ───────────────────────────────────────────────────────────────────

router.get("/batches", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, kind, file_name AS "fileName", summary, created_by AS "createdBy",
              created_at AS "createdAt", undone_at AS "undoneAt"
         FROM qbo_import_batches WHERE company_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [userOf(req).companyId],
    );
    res.json(rows);
  } catch (err) {
    fail(res, err, "batches");
  }
});

/**
 * Which of these ids does something else in the database point at? Found by looking at the
 * live tables for columns with the usual names, rather than from a fixed list, so a table added
 * later (or one that differs between environments) is still checked. Anything that can't be
 * shown to be unused is kept.
 */
/** Anything that can run a query: a pooled client inside a transaction. */
type PoolClient = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

const ACCOUNT_REF_COLUMNS = ["account_id", "cash_account_id", "chart_account_id", "gl_account_id"];
const VENDOR_REF_COLUMNS = ["vendor_id"];

async function idsInUse(client: PoolClient, columns: string[], ids: string[]): Promise<Set<string>> {
  const used = new Set<string>();
  if (ids.length === 0) return used;
  const { rows: refs } = await client.query(
    `SELECT c.table_name, c.column_name
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
      WHERE c.table_schema = 'public' AND c.column_name = ANY($1::text[]) AND c.table_name NOT LIKE 'qbo\\_%'`,
    [columns],
  );
  const quote = (name: string) => '"' + String(name).replace(/"/g, '""') + '"';
  for (const ref of refs) {
    const { rows } = await client.query(
      `SELECT DISTINCT ${quote(ref.column_name)}::text AS id FROM public.${quote(ref.table_name)} WHERE ${quote(ref.column_name)}::text = ANY($1::text[])`,
      [ids],
    );
    for (const r of rows) used.add(r.id as string);
  }
  return used;
}

/**
 * Takes out everything a history import put in. Called with the transaction already open and the
 * batch row locked; commits or rolls back itself.
 */
async function undoHistory(req: Request<any>, res: Response, client: PoolClient, batchId: string): Promise<void> {
  const user = userOf(req);
  const { companyId } = user;
  const { rows: b } = await client.query(`SELECT summary FROM qbo_import_batches WHERE id = $1`, [batchId]);
  const { bankAccountId, bankName, reconciliationId, to } = b[0].summary;

  const { rows: later } = await client.query(
    `SELECT 1 FROM reconciliations
      WHERE company_id = $1 AND bank_account_id = $2 AND status::text = 'COMPLETED' AND id <> $3 AND statement_date >= $4::date`,
    [companyId, bankAccountId, reconciliationId, to],
  );
  if (later.length) {
    await client.query("ROLLBACK");
    return void res.status(409).json({ error: "This account has been reconciled since the import. Reopen those reconciliations first." });
  }

  const { rows: items } = await client.query(`SELECT entity_type, entity_id FROM qbo_import_items WHERE batch_id = $1`, [batchId]);
  const of = (type: string) => items.filter((i) => i.entity_type === type).map((i) => i.entity_id as string);
  const txIds = of("TRANSACTION");
  for (const table of ["gl_entries", "transaction_splits", "reconciliation_items"]) {
    await client.query(`DELETE FROM ${table} WHERE transaction_id::text = ANY($1::text[])`, [txIds]);
  }
  await client.query(`DELETE FROM transactions WHERE company_id = $1 AND id::text = ANY($2::text[])`, [companyId, txIds]);
  await client.query(`DELETE FROM reconciliations WHERE company_id = $1 AND id = $2`, [companyId, reconciliationId]);

  // Vendors this import added go too, unless something else has used them since.
  const vendorIds = of("VENDOR");
  const used = await idsInUse(client, VENDOR_REF_COLUMNS, vendorIds);
  const dropVendors = vendorIds.filter((id) => !used.has(id));
  if (dropVendors.length) await client.query(`DELETE FROM vendors WHERE company_id = $1 AND id::text = ANY($2::text[])`, [companyId, dropVendors]);

  const outcome = { removed: txIds.length, keptBecauseInUse: vendorIds.length - dropVendors.length };
  await client.query(`UPDATE qbo_import_batches SET undone_at = NOW(), summary = summary || $2::jsonb WHERE id = $1`, [batchId, JSON.stringify(outcome)]);
  await client.query("COMMIT");
  await recomputeBankBalanceFromTransactions(bankAccountId, companyId);

  logAudit({
    req, companyId, userId: user.id, userEmail: user.email, userName: user.name, action: "DELETE",
    entityType: "TRANSACTION", entityId: batchId,
    description: `Undid a history import: removed ${txIds.length} transactions from ${bankName}`,
  });
  res.json(outcome);
}

router.post("/batches/:id/undo", async (req, res) => {
  const client = await pool.connect();
  try {
    const user = userOf(req);
    const { companyId } = user;
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 77))", [companyId]);
    const { rows: found } = await client.query(
      `SELECT id, kind, undone_at FROM qbo_import_batches WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [req.params.id, companyId],
    );
    const batch = found[0];
    if (!batch) { await client.query("ROLLBACK"); return void res.status(404).json({ error: "Import not found." }); }
    if (batch.undone_at) { await client.query("ROLLBACK"); return void res.status(409).json({ error: "That import was already undone." }); }
    if (batch.kind === "HISTORY") return void (await undoHistory(req, res, client, batch.id));
    if (batch.kind !== "ACCOUNTS" && batch.kind !== "VENDORS") {
      await client.query("ROLLBACK");
      return void res.status(400).json({ error: "That kind of import can't be undone here." });
    }

    const entity = batch.kind === "ACCOUNTS" ? "ACCOUNT" : "VENDOR";
    const { rows: items } = await client.query(
      `SELECT entity_id FROM qbo_import_items WHERE batch_id = $1 AND entity_type = $2`,
      [batch.id, entity],
    );
    const ids = items.map((i) => i.entity_id as string);
    let removable = new Set(ids);

    if (ids.length) {
      const used = await idsInUse(client, batch.kind === "ACCOUNTS" ? ACCOUNT_REF_COLUMNS : VENDOR_REF_COLUMNS, ids);
      for (const id of used) removable.delete(id);

      if (batch.kind === "ACCOUNTS") {
        // An account that something else still hangs under has to stay too.
        let changed = true;
        while (changed) {
          changed = false;
          const { rows: kids } = await client.query(
            `SELECT id, parent_id FROM chart_of_accounts WHERE company_id = $1 AND parent_id = ANY($2::text[])`,
            [companyId, [...removable]],
          );
          for (const k of kids) {
            if (!removable.has(k.id as string) && removable.delete(k.parent_id as string)) changed = true;
          }
        }
      }
    }

    const deleteIds = [...removable];
    if (deleteIds.length) {
      if (batch.kind === "ACCOUNTS") {
        await client.query(`DELETE FROM qbo_account_map WHERE company_id = $1 AND account_id = ANY($2::text[])`, [companyId, deleteIds]);
        await client.query(`DELETE FROM chart_of_accounts WHERE company_id = $1 AND id = ANY($2::text[])`, [companyId, deleteIds]);
      } else {
        await client.query(`DELETE FROM vendors WHERE company_id = $1 AND id = ANY($2::text[])`, [companyId, deleteIds]);
      }
    }
    const kept = ids.length - deleteIds.length;
    await client.query(
      `UPDATE qbo_import_batches SET undone_at = NOW(), summary = summary || $2::jsonb WHERE id = $1`,
      [batch.id, JSON.stringify({ removed: deleteIds.length, keptBecauseInUse: kept })],
    );
    await client.query("COMMIT");

    logAudit({
      req, companyId, userId: user.id, userEmail: user.email, userName: user.name, action: "DELETE",
      entityType: entity, entityId: batch.id,
      description: `Undid a QuickBooks import: removed ${deleteIds.length} ${entity === "ACCOUNT" ? "accounts" : "vendors"}${kept ? `, kept ${kept} that are in use` : ""}`,
    });
    res.json({ removed: deleteIds.length, keptBecauseInUse: kept });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    fail(res, err, "undo");
  } finally {
    client.release();
  }
});

export default router;
