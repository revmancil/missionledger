import { Router, type Request, type Response } from "express";
import { pool } from "@workspace/db";
import { applyGiverMatchesQuietly } from "../lib/giverMatching";
import type { AuthUser } from "../lib/auth";
import { logAudit } from "../lib/audit";
import { recomputeBankBalanceFromTransactions } from "../lib/bankBalance";
import { ImportFileError, decodeUpload, nameKey, readTable } from "../lib/qboFiles";
import {
  LINE_TYPE_LABEL,
  accountFor,
  classify,
  combineStatements,
  matchToQuickBooks,
  mergeVendorLines,
  monthEndBalances,
  parseStatement,
  parseVendorTransactions,
  type Choices,
  type History,
  type LineType,
  type MatchResult,
  type PlannedLine,
} from "../lib/bankHistory";

/**
 * Building a bank account's past from its statements. Mounted under /qbo-import/history, so the
 * admin, finance-access and Enterprise checks have already run.
 *
 * "Preview, then confirm", like the other import steps. The confirm step re-reads the files,
 * writes everything in one database transaction, and keeps it only if the register then agrees
 * with the bank's own balance at the end of every month.
 */

const router = Router();
const userOf = (req: Request<any>) => (req as any).user as AuthUser;

interface Db { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }
interface Account { id: string; code: string; name: string; type: string }
interface Bank { id: string; name: string; lastFour: string | null; glAccountId: string }

const MAX_FILES = 24;
const MAX_LINES = 60_000;

class Refused extends Error {}

function fail(res: Response, err: unknown, what: string): void {
  if (err instanceof ImportFileError || err instanceof Refused) return void res.status(400).json({ error: err.message });
  console.error(`[history-import] ${what}:`, err);
  res.status(500).json({ error: "Internal server error" });
}

async function tables(list: unknown) {
  const files = Array.isArray(list) ? list : [];
  if (files.length > MAX_FILES) throw new ImportFileError(`Choose ${MAX_FILES} files at most.`);
  const out = [];
  for (const f of files) {
    const name = String((f as any)?.fileName ?? "file").slice(0, 120);
    out.push({ name, table: await readTable(decodeUpload((f as any)?.fileBase64)) });
  }
  return out;
}

async function readFiles(body: any) {
  const history = combineStatements((await tables(body?.statements)).map((f) => parseStatement(f.table, f.name)));
  if (history.lines.length > MAX_LINES) throw new ImportFileError("That is too many transactions to import at once.");
  const vendorLines = mergeVendorLines((await tables(body?.vendorFiles)).map((f) => parseVendorTransactions(f.table, f.name)));
  return { history, vendorLines };
}

async function loadBank(db: Db, companyId: string, bankAccountId: unknown): Promise<Bank> {
  const { rows } = await db.query(
    `SELECT b.id, b.name, b.last_four AS "lastFour", c.id AS "glAccountId"
       FROM bank_accounts b
       LEFT JOIN chart_of_accounts c ON c.id::text = b.gl_account_id::text AND c.company_id::text = b.company_id::text AND c.coa_type = 'ASSET'
      WHERE b.id = $1 AND b.company_id = $2`,
    [String(bankAccountId ?? ""), companyId],
  );
  if (!rows[0]) throw new Refused("Choose the bank account these statements belong to.");
  if (!rows[0].glAccountId) {
    throw new Refused(`Link "${rows[0].name}" to a cash account on the Bank Accounts page first.`);
  }
  return rows[0] as Bank;
}

async function loadAccounts(db: Db, companyId: string): Promise<Account[]> {
  const { rows } = await db.query(
    `SELECT id, code, name, coa_type::text AS type FROM chart_of_accounts
      WHERE company_id = $1 AND is_active = true ORDER BY code`,
    [companyId],
  );
  return rows as Account[];
}

async function loadVendors(db: Db, companyId: string) {
  const { rows } = await db.query(`SELECT id, name FROM vendors WHERE company_id = $1`, [companyId]);
  return rows as Array<{ id: string; name: string }>;
}

const usDay = (ymd: string) => `${ymd.slice(5, 7)}/${ymd.slice(8, 10)}/${ymd.slice(0, 4)}`;

/** Reasons the history can't go in as things stand. */
async function findBlockers(db: Db, companyId: string, bank: Bank, history: History): Promise<string[]> {
  const blockers: string[] = [];
  const { rows: reg } = await db.query(
    `SELECT COUNT(*)::int AS n, to_char(MIN(date), 'YYYY-MM-DD') AS first, to_char(MAX(date), 'YYYY-MM-DD') AS last
       FROM transactions
      WHERE company_id = $1 AND bank_account_id = $2 AND is_void = false AND date < ($3::date + 1)`,
    [companyId, bank.id, history.to],
  );
  if (reg[0].n > 0) {
    blockers.push(
      `"${bank.name}" already has ${Number(reg[0].n).toLocaleString("en-US")} transaction(s) between ${usDay(reg[0].first)} and ${usDay(reg[0].last)}, including any opening balance. The statements would count them a second time. Void or remove them first.`,
    );
  }
  // An opening balance dated after the statements would still sit on top of them.
  const { rows: ob } = await db.query(
    `SELECT COUNT(*)::int AS n FROM transactions
      WHERE company_id = $1 AND bank_account_id = $2 AND is_void = false AND date >= ($3::date + 1)
        AND (payee = 'Opening Balance' OR journal_entry_id::text = (SELECT opening_balance_entry_id::text FROM companies WHERE id::text = $1::text))`,
    [companyId, bank.id, history.to],
  );
  if (ob[0].n > 0) {
    blockers.push(`"${bank.name}" has an opening balance dated after these statements. The statements already include that money, so void the opening balance first.`);
  }
  const { rows: je } = await db.query(
    `SELECT COUNT(*)::int AS n FROM gl_entries
      WHERE company_id = $1 AND account_id = $2 AND is_void = false AND source_type::text = 'MANUAL_JE' AND date < ($3::date + 1)`,
    [companyId, bank.glAccountId, history.to],
  );
  if (je[0].n > 0) {
    blockers.push(`There are ${je[0].n} journal entry line(s) on this bank's cash account dated ${usDay(history.to)} or earlier. Void those entries first.`);
  }
  const { rows: rec } = await db.query(
    `SELECT COUNT(*)::int AS n FROM reconciliations WHERE company_id = $1 AND bank_account_id = $2 AND status::text = 'COMPLETED'`,
    [companyId, bank.id],
  );
  if (rec[0].n > 0) blockers.push(`"${bank.name}" already has a completed reconciliation. History can only be added before the first one.`);
  const { rows: co } = await db.query(`SELECT to_char(closed_until, 'YYYY-MM-DD') AS closed FROM companies WHERE id = $1`, [companyId]);
  if (co[0]?.closed && history.from <= co[0].closed) {
    blockers.push(`The books are closed through ${usDay(co[0].closed)}. Reopen the period first.`);
  }
  const { rows: shared } = await db.query(
    `SELECT name FROM bank_accounts WHERE company_id = $1 AND gl_account_id = $2 AND id <> $3`,
    [companyId, bank.glAccountId, bank.id],
  );
  if (shared.length > 0) {
    blockers.push(`"${shared[0].name}" uses the same cash account. Give each bank account its own before importing.`);
  }
  return blockers;
}

async function prepare(db: Db, companyId: string, body: any) {
  const { history, vendorLines } = await readFiles(body);
  const bank = await loadBank(db, companyId, body?.bankAccountId);
  const vendors = await loadVendors(db, companyId);
  const match: MatchResult = matchToQuickBooks(history.lines.map(classify), vendorLines, vendors.map((v) => v.name));
  return { history, vendorLines, bank, vendors, match };
}

function tally<T>(lines: PlannedLine[], keyOf: (l: PlannedLine) => string | null, make: (l: PlannedLine) => T) {
  const map = new Map<string, T & { count: number; total: number }>();
  for (const l of lines) {
    const key = keyOf(l);
    if (!key) continue;
    let row = map.get(key);
    if (!row) { row = { ...make(l), count: 0, total: 0 }; map.set(key, row); }
    row.count++;
    row.total += l.amount;
  }
  return [...map.values()].sort((a, b) => b.total - a.total);
}

/** A starting point the person can change. Only offered where the account name makes it obvious. */
function suggest(accounts: Account[], remembered: Map<string, string>, categoryNames: string[], bank: Bank) {
  const usable = accounts.filter((a) => a.id !== bank.glAccountId);
  const byName = (type: string | null, pattern: RegExp) => usable.find((a) => (!type || a.type === type) && pattern.test(a.name))?.id;
  const review = byName("EXPENSE", /ask my accountant|uncategori[sz]ed|suspense/i);
  const savings = byName("ASSET", /savings/i);
  const online = byName("INCOME", /online|mobile|electronic giving/i) ?? byName("INCOME", /tithe/i);
  const types: Partial<Record<LineType, string | undefined>> = {
    ELECTRONIC_IN: online,
    ZELLE_IN: online,
    COUNTER_IN: byName("INCOME", /plate|loose/i) ?? byName("INCOME", /tithe/i),
    TRANSFER_IN: savings,
    TRANSFER_OUT: savings,
    CHECK: review,
    CARD_OUT: review,
    CARD_IN: review,
    ZELLE_OUT: review,
    ELECTRONIC_OUT: review,
    OTHER_OUT: review,
    OTHER_IN: byName("INCOME", /misc/i),
  };
  const known = new Set(usable.map((a) => a.id));
  const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const categories: Record<string, string> = {};
  for (const name of categoryNames) {
    const id = remembered.get(name.toLowerCase()) ?? usable.find((a) => plain(a.name) === plain(name))?.id;
    if (id && known.has(id)) categories[name] = id;
  }
  const openingAccountId =
    byName("EQUITY", /opening bal/i) ?? byName("EQUITY", /unrestricted|without donor|net asset|fund balance/i) ?? usable.find((a) => a.type === "EQUITY")?.id ?? null;
  return { types: Object.fromEntries(Object.entries(types).filter(([, v]) => v)), categories, openingAccountId };
}

router.post("/preview", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const { history, vendorLines, bank, vendors, match } = await prepare(pool, companyId, req.body);
    const accounts = await loadAccounts(pool, companyId);
    const { rows: map } = await pool.query(`SELECT qbo_key, account_id FROM qbo_account_map WHERE company_id = $1`, [companyId]);
    const remembered = new Map<string, string>(map.map((r) => [r.qbo_key as string, r.account_id as string]));

    const categories = tally(match.lines, (l) => l.category, (l) => ({ name: l.category! }));
    const have = new Set(vendors.map((v) => nameKey(v.name)));
    const newVendors = new Set(match.lines.filter((l) => l.vendor && !have.has(nameKey(l.vendor))).map((l) => nameKey(l.vendor!)));

    const warnings: string[] = [];
    if (history.accountNumber && bank.lastFour && !history.accountNumber.endsWith(bank.lastFour)) {
      warnings.push(`The statements are for an account ending ${history.accountNumber.slice(-4)}, but "${bank.name}" ends ${bank.lastFour}.`);
    }
    if (match.likely > 0) {
      warnings.push(`${match.likely} check(s) match a QuickBooks entry for the same amount under a slightly different check number. The payee and category are filled in, and each is marked "Check needed" in its memo. Confirm them against the check images, especially before preparing 1099s.`);
    }
    if (match.sameNumberDifferentAmount > 0) {
      warnings.push(`${match.sameNumberDifferentAmount} check(s) cleared for a different amount than QuickBooks shows. The bank's amount is used and they are not labelled from QuickBooks.`);
    }
    if (match.neverCleared > 0) {
      warnings.push(`${match.neverCleared} QuickBooks check(s) don't appear on these statements. They are not imported; review whether any are still outstanding.`);
    }

    res.json({
      summary: {
        lines: history.lines.length, from: history.from, to: history.to,
        opening: history.opening, closing: history.closing, months: monthEndBalances(history.lines),
      },
      types: tally(match.lines, (l) => l.type, (l) => ({ type: l.type, label: LINE_TYPE_LABEL[l.type], direction: l.direction })),
      categories,
      // The biggest payees; everything else follows its type or QuickBooks category.
      payees: tally(match.lines, (l) => l.group, (l) => ({ group: l.group, name: l.payee, type: l.type, direction: l.direction })).slice(0, 300),
      quickBooks: vendorLines.length
        ? { matched: match.matched, checks: match.quickBooksChecks, differentAmount: match.sameNumberDifferentAmount, neverCleared: match.neverCleared }
        : null,
      newVendors: newVendors.size,
      accounts: accounts.filter((a) => a.id !== bank.glAccountId),
      suggested: suggest(accounts, remembered, categories.map((c) => c.name), bank),
      blockers: await findBlockers(pool, companyId, bank, history),
      warnings,
    });
  } catch (err) {
    fail(res, err, "preview");
  }
});

function readChoices(raw: any, allowed: Set<string>): Choices {
  const check = (id: unknown): string => {
    if (typeof id !== "string" || !allowed.has(id)) throw new Refused("One of the chosen accounts isn't available. Reload and choose again.");
    return id;
  };
  const record = (o: unknown): Record<string, string> => {
    const out: Record<string, string> = {};
    if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) if (v) out[k] = check(v);
    return out;
  };
  return {
    types: record(raw?.types),
    categories: record(raw?.categories),
    payees: record(raw?.payees),
    memoRules: (Array.isArray(raw?.memoRules) ? raw.memoRules : [])
      .slice(0, 100)
      .filter((r: any) => String(r?.contains ?? "").trim() && r?.accountId)
      .map((r: any) => ({ contains: String(r.contains).trim().slice(0, 100), accountId: check(r.accountId) })),
  };
}

/** Multi-row insert in pieces small enough for one statement. */
async function insertRows(db: Db, table: string, columns: string[], rows: unknown[][]): Promise<void> {
  const size = 500;
  for (let i = 0; i < rows.length; i += size) {
    const part = rows.slice(i, i + size);
    let n = 0;
    const values = part.map((row) => `(${row.map(() => `$${++n}`).join(",")})`).join(",");
    await db.query(`INSERT INTO ${table} (${columns.join(",")}) VALUES ${values}`, part.flat());
  }
}

router.post("/commit", async (req, res) => {
  const client = await pool.connect();
  try {
    const user = userOf(req);
    const { companyId } = user;
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 77))", [companyId]);

    const { history, bank, vendors, match } = await prepare(client, companyId, req.body);
    const blockers = await findBlockers(client, companyId, bank, history);
    if (blockers.length) throw new Refused(blockers[0]);

    const accounts = await loadAccounts(client, companyId);
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const allowed = new Set(accounts.filter((a) => a.id !== bank.glAccountId).map((a) => a.id));
    const choices = readChoices(req.body?.choices, allowed);
    const openingAccountId = history.opening !== 0 ? String(req.body?.openingAccountId ?? "") : "";
    if (history.opening !== 0 && !allowed.has(openingAccountId)) {
      throw new Refused("Choose the account for the starting balance.");
    }

    const chosen = match.lines.map((line) => {
      const accountId = accountFor(line, choices);
      if (!accountId) throw new Refused(`Choose an account for "${LINE_TYPE_LABEL[line.type]}".`);
      return accountId;
    });

    const { rows: b } = await client.query(
      `INSERT INTO qbo_import_batches (id, company_id, kind, file_name, summary, created_by)
       VALUES (gen_random_uuid()::text, $1, 'HISTORY', $2, '{}', $3) RETURNING id`,
      [companyId, bank.name.slice(0, 200), user.email ?? user.id],
    );
    const batchId = b[0].id as string;
    const items: unknown[][] = [];

    // Vendors the matched payments need.
    const vendorId = new Map(vendors.map((v) => [nameKey(v.name), v.id]));
    let vendorsCreated = 0;
    if (req.body?.createVendors !== false) {
      const missing = new Map<string, string>();
      for (const l of match.lines) if (l.vendor && !vendorId.has(nameKey(l.vendor))) missing.set(nameKey(l.vendor), l.vendor);
      const rows: unknown[][] = [];
      for (const [key, name] of missing) {
        const id = crypto.randomUUID();
        vendorId.set(key, id);
        rows.push([id, companyId, name.slice(0, 200), true]);
        items.push([batchId, companyId, "VENDOR", id]);
      }
      await insertRows(client, "vendors", ["id", "company_id", "name", "is_active"], rows);
      vendorsCreated = rows.length;
    }

    // Register rows and their two ledger entries. createdAt steps by a millisecond so the
    // register keeps the bank's order within a day.
    const started = Date.now() - history.lines.length - 1;
    const stamp = (i: number) => new Date(started + i).toISOString().replace("T", " ").replace("Z", "");
    const register: unknown[][] = [];
    const ledger: unknown[][] = [];
    const add = (i: number, row: {
      date: string; payee: string; cents: number; type: "DEBIT" | "CREDIT"; accountId: string;
      vendor?: string | null; memo?: string | null; check?: string | null;
      written?: string | null; kind?: "CARD" | "TRANSFER" | "ZELLE_IN" | null;
    }) => {
      const id = crypto.randomUUID();
      const at = `${row.date} 12:00:00`;
      const amount = (row.cents / 100).toFixed(2);
      const payee = row.payee.slice(0, 200);
      register.push([
        id, companyId, bank.id, at, payee, row.vendor ?? null, amount, row.type, "RECONCILED", row.accountId, false,
        row.memo?.slice(0, 500) ?? null, row.check ?? null, false, false,
        `${amount}_${row.date}_${payee.trim().toLowerCase().replace(/\s+/g, " ")}`, stamp(i),
        row.written ?? null, row.kind ?? null,
      ]);
      items.push([batchId, companyId, "TRANSACTION", id]);
      const cash = byId.get(bank.glAccountId)!;
      const other = byId.get(row.accountId)!;
      const bankSide = row.type === "CREDIT" ? "DEBIT" : "CREDIT";
      for (const [account, side] of [[cash, bankSide], [other, bankSide === "DEBIT" ? "CREDIT" : "DEBIT"]] as const) {
        ledger.push([crypto.randomUUID(), companyId, id, "TRANSACTION", account.id, account.code, account.name, side, amount, payee, at, false]);
      }
    };

    if (history.opening !== 0) {
      add(0, {
        date: history.from, payee: "Balance brought forward", cents: Math.abs(history.opening),
        type: history.opening > 0 ? "CREDIT" : "DEBIT", accountId: openingAccountId,
        memo: "Bank balance before the first imported statement line",
      });
    }
    match.lines.forEach((l, i) => {
      if (l.amount === 0) return;
      add(i + 1, {
        date: l.date, payee: l.payee, cents: l.amount, type: l.direction === "IN" ? "CREDIT" : "DEBIT",
        accountId: chosen[i], vendor: l.vendor ? vendorId.get(nameKey(l.vendor)) ?? null : null,
        memo: (l.likelyNumber ? `Check needed: QuickBooks has this as check #${l.likelyNumber}. ` : "")
          + (l.memo ? `${l.memo} (${l.description})` : l.description),
        check: l.checkNumber, written: l.writtenDate,
        kind: l.type === "CARD_OUT" ? "CARD" : l.type === "TRANSFER_OUT" ? "TRANSFER" : l.type === "ZELLE_IN" ? "ZELLE_IN" : null,
      });
    });

    await insertRows(client, "transactions", [
      "id", "company_id", "bank_account_id", "date", "payee", "vendor_id", "amount", "transaction_type", "transaction_status",
      "chart_account_id", "is_split", "memo", "check_number", "is_void", "exclude_from_gl", "transaction_fingerprint", "created_at",
      "check_written_date", "import_line_kind",
    ], register);
    await insertRows(client, "gl_entries", [
      "id", "company_id", "transaction_id", "source_type", "account_id", "account_code", "account_name", "entry_type",
      "amount", "description", "date", "is_void",
    ], ledger);

    // The proof: month by month, the register must say what the bank said.
    const { rows: months } = await client.query(
      `SELECT to_char(date, 'YYYY-MM') AS month,
              ROUND(SUM(CASE WHEN transaction_type::text = 'CREDIT' THEN amount ELSE -amount END) * 100)::bigint AS net
         FROM transactions
        WHERE company_id = $1 AND bank_account_id = $2 AND is_void = false AND date < ($3::date + 1)
        GROUP BY 1 ORDER BY 1`,
      [companyId, bank.id, history.to],
    );
    const bankMonths = monthEndBalances(history.lines);
    let running = 0;
    const agrees = months.length === bankMonths.length && months.every((m, i) => {
      running += Number(m.net);
      return m.month === bankMonths[i].month && running === bankMonths[i].balance;
    });
    if (!agrees) throw new Error("History import does not agree with the bank balances; nothing was saved.");

    // Record the imported period as reconciled, so the next reconciliation starts from here.
    const reconciliationId = crypto.randomUUID();
    await client.query(
      `INSERT INTO reconciliations (id, company_id, bank_account_id, statement_date, statement_balance, opening_balance,
                                    cleared_balance, difference, status, reconciled_by, reconciled_at)
       VALUES ($1, $2, $3, $4, $5, 0, $5, 0, 'COMPLETED', $6, NOW())`,
      [reconciliationId, companyId, bank.id, `${history.to} 12:00:00`, (history.closing / 100).toFixed(2), user.email ?? user.id],
    );
    // The reconciliation screen adds up its lines, so it needs every one of them, marked cleared.
    // The opening balance is one of those lines, which is why the record's own opening balance is 0.
    await insertRows(client, "reconciliation_items", ["id", "reconciliation_id", "transaction_id", "cleared"],
      register.map((row) => [crypto.randomUUID(), reconciliationId, row[0], true]));

    await insertRows(client, "qbo_import_items", ["batch_id", "company_id", "entity_type", "entity_id"], items);
    const summary = {
      transactions: register.length, from: history.from, to: history.to, closing: history.closing,
      months: bankMonths.length, matched: match.matched, vendorsCreated,
      bankAccountId: bank.id, bankName: bank.name, reconciliationId,
    };
    await client.query(`UPDATE qbo_import_batches SET summary = $2 WHERE id = $1`, [batchId, JSON.stringify(summary)]);
    await client.query("COMMIT");

    await recomputeBankBalanceFromTransactions(bank.id, companyId);
    await applyGiverMatchesQuietly(companyId);
    logAudit({
      req, companyId, userId: user.id, userEmail: user.email, userName: user.name, action: "CREATE",
      entityType: "TRANSACTION", entityId: batchId,
      description: `History import: ${register.length} transactions from bank statements into ${bank.name}, ${history.from} to ${history.to}`,
    });
    res.status(201).json({ batchId, ...summary });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    fail(res, err, "commit");
  } finally {
    client.release();
  }
});

export default router;
