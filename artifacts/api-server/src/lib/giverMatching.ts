/**
 * Whose each Zelle payment is. The bank prints the sender's name on the line; someone says once who
 * that name belongs to, and it is applied to every such line, now and after later imports.
 *
 * Matches are kept apart from the register so they outlive it: undoing and re-running a history
 * import deletes the lines, and the same names are filled in again.
 */
import { pool } from "@workspace/db";
import { personKey } from "./giving";

export type Db = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
};

const US_STATES = "AL|AK|AZ|AR|CA|CO|CT|DE|DC|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY";

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** The sender's name in a statement description such as "01/05 ZELLE JANE DOE AUSTIN TX". */
export function zelleName(description: string): string | null {
  const text = squash(description);
  const at = text.search(/\bzelle\b/i);
  if (at < 0) return null;
  let rest = text.slice(at + "zelle".length);
  // Where a state ends the line, the word before it is the city.
  const state = rest.match(new RegExp(`\\s+(${US_STATES})$`));
  if (state) rest = rest.slice(0, state.index);
  rest = rest
    .replace(/^[\s:*-]*(?:(?:money|payment|transfer|credit|deposit)\b\s*)*(?:received\b\s*)?(?:from\b\s*)?/i, "")
    // Confirmation codes and reference numbers after the name.
    .replace(/\s+(?:conf(?:irmation)?|ref(?:erence)?|id)\b.*$/i, "")
    .replace(/\S*\d\S*/g, "");
  let words = squash(rest).split(" ").filter(Boolean);
  if (state && words.length > 2) words = words.slice(0, -1);
  return words.join(" ") || null;
}

export interface ZelleLine {
  id: string;
  key: string;
  name: string;
  amount: number;
  date: string;
}

/**
 * Money received by Zelle that no one is recorded against. A line that was matched and then had its
 * name removed by hand stays out, so the match doesn't put it back.
 */
export async function openZelleLines(db: Db, companyId: string): Promise<ZelleLine[]> {
  const { rows } = await db.query(
    `SELECT t.id::text AS id, t.payee, t.import_line_kind AS kind, t.amount::float8 AS amount,
            to_char(t.date, 'YYYY-MM-DD') AS date
       FROM transactions t
      WHERE t.company_id::text = $1 AND t.is_void = false AND t.transaction_type::text = 'CREDIT'
        AND COALESCE(TRIM(t.donor_name), '') = '' AND t.giver_match_id IS NULL
        AND (t.import_line_kind = 'ZELLE_IN' OR (t.import_line_kind IS NULL AND t.payee ~* '\\mzelle\\M'))
        AND NOT EXISTS (SELECT 1 FROM donations d WHERE d.transaction_id::text = t.id::text AND d.company_id::text = t.company_id::text)
      ORDER BY t.date, t.id`,
    [companyId],
  );
  return rows.flatMap((r) => {
    // The history import has already reduced the payee to the name.
    const name = r.kind === "ZELLE_IN" ? squash(String(r.payee ?? "")) : zelleName(String(r.payee ?? ""));
    return name ? [{ id: r.id as string, key: personKey(name), name, amount: Number(r.amount), date: r.date as string }] : [];
  });
}

/** Fills in the person on every open line whose name has been matched. Returns how many lines. */
export async function applyGiverMatches(companyId: string, db: Db = pool as unknown as Db): Promise<number> {
  // A name two people share would be credited to neither, so such a match waits until that's fixed.
  const { rows: matches } = await db.query(
    `SELECT m.id, m.bank_key AS key, d.name
       FROM giver_matches m
       JOIN donors d ON d.id::text = m.donor_id AND d.company_id::text = m.company_id::text
      WHERE m.company_id = $1 AND NOT m.not_gift
        AND (SELECT COUNT(*) FROM donors x WHERE x.company_id::text = m.company_id::text AND LOWER(TRIM(x.name)) = LOWER(TRIM(d.name))) = 1`,
    [companyId],
  );
  if (!matches.length) return 0;
  const lines = await openZelleLines(db, companyId);
  let named = 0;
  for (const match of matches) {
    const ids = lines.filter((l) => l.key === match.key).map((l) => l.id);
    if (!ids.length) continue;
    const result = await db.query(
      `UPDATE transactions SET donor_name = $3, giver_match_id = $4, updated_at = NOW()
        WHERE company_id = $1 AND id::text = ANY($2::text[])`,
      [companyId, ids, match.name, match.id],
    );
    named += result.rowCount ?? 0;
  }
  return named;
}

/** For use after an import: a failure here must not undo or fail what was imported. */
export async function applyGiverMatchesQuietly(companyId: string): Promise<void> {
  try {
    await applyGiverMatches(companyId);
  } catch (err) {
    console.error("[giver matches] could not apply them:", (err as Error).message);
  }
}

/** Takes a match's name back off the lines it was put on, leaving any name changed by hand since. */
export async function clearGiverMatch(db: Db, companyId: string, matchId: string): Promise<void> {
  await db.query(
    `UPDATE transactions t SET donor_name = NULL, updated_at = NOW()
      WHERE t.company_id::text = $1 AND t.giver_match_id = $2
        AND LOWER(TRIM(t.donor_name)) IN (
              SELECT LOWER(TRIM(d.name)) FROM giver_matches m
                JOIN donors d ON d.id::text = m.donor_id AND d.company_id::text = m.company_id::text
               WHERE m.id = $2 AND m.company_id::text = $1)`,
    [companyId, matchId],
  );
  await db.query(`UPDATE transactions SET giver_match_id = NULL WHERE company_id = $1 AND giver_match_id = $2`, [companyId, matchId]);
}
