/** Matching the names on Zelle payments to people (Enterprise, finance access). */
import crypto from "node:crypto";
import { Router, type Request, type Response } from "express";
import { pool } from "@workspace/db";
import { requireAuth, requireAdmin, type AuthUser } from "../lib/auth";
import { requireEnterprise, requireFinanceAccess } from "../lib/entitlements";
import { logAudit } from "../lib/audit";
import { personKey } from "../lib/giving";
import { applyGiverMatches, clearGiverMatch, openZelleLines, type Db } from "../lib/giverMatching";

type PoolClient = Db & { release: () => void };

const router = Router();
router.use(requireAuth, requireAdmin, requireFinanceAccess, requireEnterprise);

const userOf = (req: Request<any>) => (req as any).user as AuthUser;

class MatchError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

function fail(res: Response, err: unknown, what: string): void {
  if (err instanceof MatchError) return void res.status(err.status).json({ error: err.message });
  console.error(`[giver matches] ${what} failed:`, err);
  res.status(500).json({ error: "Internal server error" });
}

async function inTransaction<T>(companyId: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = (await pool.connect()) as unknown as PoolClient;
  try {
    await client.query("BEGIN");
    // The same lock as member records, so a merge can't remove someone while they're being matched.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`members:${companyId}`]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** The one person whose name is the same but for middle names, initials and suffixes, if there is one. */
function suggest(name: string, people: { name: string }[]): string | null {
  const ends = (n: string) => {
    const words = personKey(n).replace(/[.,]/g, "").split(" ").filter((w) => !/^(jr|sr|ii|iii|iv)$/.test(w));
    return words.length > 1 ? `${words[0]} ${words[words.length - 1]}` : words.join(" ");
  };
  const exact = people.filter((p) => personKey(p.name) === personKey(name));
  const found = exact.length ? exact : people.filter((p) => ends(p.name) === ends(name));
  return found.length === 1 ? found[0]!.name : null;
}

router.get("/zelle", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const [lines, { rows: people }, { rows: matches }] = await Promise.all([
      openZelleLines(pool as unknown as Db, companyId),
      pool.query(`SELECT name FROM donors WHERE company_id = $1 ORDER BY LOWER(name)`, [companyId]),
      pool.query(
        `SELECT m.id, m.bank_key AS key, m.bank_name AS "bankName", m.not_gift AS "notGift", d.name AS person,
                COUNT(t.id)::int AS count, COALESCE(SUM(t.amount), 0)::float8 AS total,
                to_char(MIN(t.date), 'YYYY-MM-DD') AS first, to_char(MAX(t.date), 'YYYY-MM-DD') AS last
           FROM giver_matches m
           LEFT JOIN donors d ON d.id::text = m.donor_id AND d.company_id::text = m.company_id::text
           LEFT JOIN transactions t ON t.giver_match_id = m.id AND t.company_id::text = m.company_id::text AND t.is_void = false
          WHERE m.company_id = $1
          GROUP BY m.id, m.bank_key, m.bank_name, m.not_gift, d.name`,
        [companyId],
      ),
    ]);

    const open = new Map<string, { key: string; bankName: string; count: number; cents: number; first: string; last: string }>();
    for (const line of lines) {
      const row = open.get(line.key) ?? { key: line.key, bankName: line.name, count: 0, cents: 0, first: line.date, last: line.date };
      row.count += 1;
      row.cents += Math.round(line.amount * 100);
      row.last = line.date;
      open.set(line.key, row);
    }

    const names: unknown[] = [];
    for (const match of matches) {
      const waiting = open.get(match.key);
      if (match.notGift) {
        open.delete(match.key);
        names.push({
          ...match, status: "notGift", matchId: match.id,
          count: waiting?.count ?? 0, total: (waiting?.cents ?? 0) / 100, first: waiting?.first ?? null, last: waiting?.last ?? null,
        });
        continue;
      }
      // A match whose person was removed, or now shares a name, has to be made again.
      const usable = match.person && people.filter((p) => personKey(p.name) === personKey(match.person)).length === 1;
      if (!usable) continue;
      open.delete(match.key);
      names.push({ ...match, status: "matched", matchId: match.id, count: match.count + (waiting?.count ?? 0), total: (Math.round(match.total * 100) + (waiting?.cents ?? 0)) / 100 });
    }
    for (const row of open.values()) {
      const { cents, ...rest } = row;
      names.push({ ...rest, total: cents / 100, status: "open", matchId: null, person: null, suggestion: suggest(row.bankName, people) });
    }

    res.json({
      names: (names as { total: number; bankName: string }[]).sort((a, b) => b.total - a.total || a.bankName.localeCompare(b.bankName)),
      people: [...new Set(people.map((p) => p.name as string))],
      // Names two or more people have: a payment can't be matched to one of these.
      sharedNames: [...new Set(people.map((p) => p.name as string).filter((name) => people.filter((p) => personKey(p.name) === personKey(name)).length > 1))],
    });
  } catch (err) { fail(res, err, "list"); }
});

/** Puts matched names on any lines that have arrived since, for example from the bank feed. */
router.post("/zelle/apply", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const named = await inTransaction(companyId, (client) => applyGiverMatches(companyId, client));
    res.json({ named });
  } catch (err) { fail(res, err, "apply"); }
});

router.post("/zelle", async (req, res) => {
  try {
    const user = userOf(req);
    const { companyId } = user;
    const decisions = Array.isArray(req.body?.decisions) ? req.body.decisions : [];
    if (!decisions.length || decisions.length > 1000) throw new MatchError("Choose at least one name to save.");

    const outcome = await inTransaction(companyId, async (client) => {
      const { rows: people } = await client.query(`SELECT id::text AS id, name FROM donors WHERE company_id = $1`, [companyId]);
      let added = 0;
      for (const decision of decisions) {
        const bankName = String(decision?.bankName ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
        const notGift = decision?.notGift === true;
        const personName = String(decision?.personName ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
        if (!bankName || (!notGift && !personName)) throw new MatchError("Each name needs a person, or to be marked as not a gift.");

        let donorId: string | null = null;
        if (!notGift) {
          const same = people.filter((p) => personKey(p.name) === personKey(personName));
          if (same.length > 1) {
            throw new MatchError(`More than one person is named "${personName}". Rename or merge them on the Members page first.`, 409);
          }
          if (same.length) donorId = same[0].id;
          else {
            donorId = crypto.randomUUID();
            await client.query(`INSERT INTO donors (id, company_id, name) VALUES ($1, $2, $3)`, [donorId, companyId, personName]);
            people.push({ id: donorId, name: personName });
            added += 1;
          }
        }

        const key = personKey(bankName);
        const { rows: before } = await client.query(`SELECT id FROM giver_matches WHERE company_id = $1 AND bank_key = $2`, [companyId, key]);
        if (before[0]) await clearGiverMatch(client, companyId, before[0].id);
        await client.query(
          `INSERT INTO giver_matches (id, company_id, bank_key, bank_name, donor_id, not_gift, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (company_id, bank_key)
           DO UPDATE SET donor_id = $5, not_gift = $6, created_by = $7, updated_at = NOW()`,
          [crypto.randomUUID(), companyId, key, bankName, donorId, notGift, user.email ?? user.id],
        );
      }
      return { saved: decisions.length, added, named: await applyGiverMatches(companyId, client) };
    });

    logAudit({
      req, companyId, userId: user.id, userEmail: user.email, userName: user.name, action: "UPDATE",
      entityType: "TRANSACTION", entityId: null,
      description: `Matched ${outcome.saved} Zelle names: ${outcome.named} payments given a name, ${outcome.added} people added`,
    });
    res.json(outcome);
  } catch (err) { fail(res, err, "save"); }
});

router.delete("/zelle/:id", async (req, res) => {
  try {
    const user = userOf(req);
    const { companyId } = user;
    const bankName = await inTransaction(companyId, async (client) => {
      const { rows } = await client.query(`SELECT bank_name FROM giver_matches WHERE company_id = $1 AND id = $2`, [companyId, req.params.id]);
      if (!rows[0]) throw new MatchError("That match wasn't found.", 404);
      await clearGiverMatch(client, companyId, req.params.id);
      await client.query(`DELETE FROM giver_matches WHERE company_id = $1 AND id = $2`, [companyId, req.params.id]);
      return rows[0].bank_name as string;
    });
    logAudit({
      req, companyId, userId: user.id, userEmail: user.email, userName: user.name, action: "UPDATE",
      entityType: "TRANSACTION", entityId: null, description: `Removed the Zelle match for "${bankName}"`,
    });
    res.json({ success: true });
  } catch (err) { fail(res, err, "remove"); }
});

export default router;
