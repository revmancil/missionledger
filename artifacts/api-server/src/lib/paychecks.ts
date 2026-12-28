/** Register rows that are paychecks. IDs are compared as text: their column types vary. */
import { pool } from "@workspace/db";
import { sql } from "drizzle-orm";

export async function isPaycheck(companyId: string, transactionId: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 FROM payroll_checks WHERE company_id = $1 AND transaction_id = $2 LIMIT 1`,
    [companyId, String(transactionId)],
  );
  return rows.length > 0;
}

/** When a spoiled paycheck is reissued, the pay record follows the new register row. */
export async function movePaycheck(
  trx: { execute: (query: any) => Promise<unknown> },
  companyId: string,
  from: string,
  to: string,
): Promise<void> {
  await trx.execute(sql`UPDATE payroll_checks SET transaction_id = ${to} WHERE company_id = ${companyId} AND transaction_id = ${from}`);
}
