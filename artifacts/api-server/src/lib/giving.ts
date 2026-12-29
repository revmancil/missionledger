/**
 * Gifts and whose they are. Gifts are recorded two ways (donation lines, and deposits with a donor
 * name), and only some carry a person's id, so the rest are matched by name. A name shared by two
 * people is never guessed at.
 */
import { pool } from "@workspace/db";

export interface Gift {
  id: string;
  personId: string | null;
  name: string;
  amount: number;
  date: string;
  type: string | null;
  fund: string | null;
}

export async function loadGifts(companyId: string, year?: number): Promise<Gift[]> {
  const params: unknown[] = [companyId];
  if (year) params.push(year);
  const inYear = (column: string) => (year ? `AND EXTRACT(YEAR FROM ${column}) = $2` : "");
  const { rows } = await pool.query(
    `SELECT d.id::text AS id, d.donor_id::text AS "personId", d.donor_name AS name, d.amount::float8 AS amount,
            to_char(d.date, 'YYYY-MM-DD') AS date, d.type::text AS type, f.name AS fund
       FROM donations d
       LEFT JOIN funds f ON f.id::text = d.fund_id::text
      WHERE d.company_id::text = $1 AND COALESCE(TRIM(d.donor_name), '') <> '' ${inYear("d.date")}
        AND (d.transaction_id IS NULL OR EXISTS (
              SELECT 1 FROM transactions t WHERE t.id::text = d.transaction_id::text AND t.is_void = false))
     UNION ALL
     SELECT t.id::text, NULL, t.donor_name, t.amount::float8, to_char(t.date, 'YYYY-MM-DD'),
            CASE WHEN COALESCE(t.check_number, '') <> '' THEN 'CHECK' END, f.name
       FROM transactions t
       LEFT JOIN funds f ON f.id::text = t.fund_id::text
      WHERE t.company_id::text = $1 AND t.is_void = false AND t.transaction_type::text = 'CREDIT'
        AND COALESCE(TRIM(t.donor_name), '') <> '' ${inYear("t.date")}
        AND NOT EXISTS (SELECT 1 FROM donations d WHERE d.transaction_id::text = t.id::text AND d.company_id::text = t.company_id::text)
      ORDER BY date, id`,
    params,
  );
  return rows as Gift[];
}

export const personKey = (name: string) => name.trim().toLowerCase().replace(/\s+/g, " ");

export interface Person {
  id: string;
  name: string;
  address: string | null;
}

/**
 * Decides whose each gift is. `personId` is null for a name not in the directory, and the gift is
 * `shared` when several people have that name and the gift doesn't say which.
 */
export function assignGifts(gifts: Gift[], people: Person[]) {
  const byId = new Map(people.map((p) => [p.id, p]));
  const byName = new Map<string, Person[]>();
  for (const p of people) {
    const key = personKey(p.name);
    byName.set(key, [...(byName.get(key) ?? []), p]);
  }
  return gifts.map((gift) => {
    const linked = gift.personId ? byId.get(gift.personId) : undefined;
    if (linked) return { gift, person: linked, shared: false };
    const same = byName.get(personKey(gift.name)) ?? [];
    return { gift, person: same.length === 1 ? same[0]! : null, shared: same.length > 1 };
  });
}

export async function loadPeople(companyId: string): Promise<Person[]> {
  const { rows } = await pool.query(
    `SELECT id::text AS id, name, address FROM donors WHERE company_id = $1`,
    [companyId],
  );
  return rows as Person[];
}
