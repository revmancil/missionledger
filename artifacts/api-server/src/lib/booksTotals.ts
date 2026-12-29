/**
 * Income and expense as the books have them: the same ledger lines the Profit & Loss totals. Giving
 * records say who gave, and a gift on a deposit is already in the books, so they are never added here.
 */
import { pool } from "@workspace/db";

export async function booksTotals(companyId: string, from?: Date, to?: Date): Promise<{ income: number; expenses: number }> {
  const params: unknown[] = [companyId];
  let within = "";
  if (from) within += ` AND g.date >= $${params.push(from)}`;
  if (to) within += ` AND g.date <= $${params.push(to)}`;
  const { rows } = await pool.query(
    `SELECT c.coa_type::text AS type,
            ROUND(SUM(CASE WHEN g.entry_type = 'CREDIT' THEN g.amount ELSE -g.amount END)::numeric, 2)::float8 AS net
       FROM gl_entries g
       INNER JOIN chart_of_accounts c ON c.id::text = g.account_id::text AND c.company_id::text = g.company_id::text
       LEFT JOIN journal_entries je ON je.id::text = g.journal_entry_id::text
      WHERE g.company_id = $1 AND g.is_void = false AND c.coa_type IN ('INCOME', 'EXPENSE')
        AND (g.journal_entry_id IS NULL OR (je.id IS NOT NULL AND je.status != 'VOID'))${within}
      GROUP BY c.coa_type`,
    params,
  );
  const net = (type: string) => Number(rows.find((r) => r.type === type)?.net ?? 0);
  return { income: net("INCOME"), expenses: -net("EXPENSE") || 0 };
}
