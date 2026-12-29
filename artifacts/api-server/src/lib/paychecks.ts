/**
 * Register rows that belong to payroll (paychecks and tax deposits), and the lock a filed Form 941
 * puts on a quarter. IDs are compared as text: their column types vary.
 */
import { pool } from "@workspace/db";
import { sql } from "drizzle-orm";
import { quarterOf } from "./form941";

export async function payrollRecordFor(companyId: string, transactionId: string): Promise<"paycheck" | "deposit" | null> {
  const { rows } = await pool.query(
    `SELECT 'paycheck' AS kind FROM payroll_checks WHERE company_id = $1 AND transaction_id = $2
     UNION ALL
     SELECT 'deposit' AS kind FROM payroll_deposits WHERE company_id = $1 AND transaction_id = $2
     LIMIT 1`,
    [companyId, String(transactionId)],
  );
  return rows[0]?.kind ?? null;
}

export const quarterName = (year: number, quarter: number) =>
  `the ${["first", "second", "third", "fourth"][quarter - 1]} quarter of ${year}`;

export async function isQuarterFiled(companyId: string, year: number, quarter: number): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 FROM payroll_filings WHERE company_id = $1 AND year = $2 AND quarter = $3`,
    [companyId, year, quarter],
  );
  return rows.length > 0;
}

/** Why a payday dated `day` can't be added or removed, or null if it can. */
export async function filedQuarterMessage(companyId: string, day: string): Promise<string | null> {
  const year = Number(day.slice(0, 4));
  const quarter = quarterOf(day);
  if (!(await isQuarterFiled(companyId, year, quarter))) return null;
  return `Form 941 for ${quarterName(year, quarter)} is marked as filed, so its paychecks can't change. ` +
    "A change to a filed quarter is reported on Form 941-X. If it wasn't filed, unmark it on the Payroll page.";
}

/** The same, for the register row of a paycheck. Null for anything that isn't one. */
export async function filedPaycheckMessage(companyId: string, transactionId: string): Promise<string | null> {
  const { rows } = await pool.query(
    `SELECT to_char(pay_date, 'YYYY-MM-DD') AS day FROM payroll_checks WHERE company_id = $1 AND transaction_id = $2 LIMIT 1`,
    [companyId, String(transactionId)],
  );
  return rows[0] ? filedQuarterMessage(companyId, rows[0].day) : null;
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
