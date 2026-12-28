import { db, companies } from "@workspace/db";
import { eq } from "drizzle-orm";
import { asDate } from "./safeIso";

/** The last day of the closed accounting period, if any. */
export async function getClosedUntil(companyId: string): Promise<Date | null> {
  const [co] = await db.select({ closedUntil: companies.closedUntil }).from(companies).where(eq(companies.id, companyId));
  return asDate(co?.closedUntil);
}

export function isInClosedPeriod(txDate: unknown, closedUntil: unknown): boolean {
  const cu = asDate(closedUntil);
  if (!cu) return false;
  const d = asDate(txDate);
  if (!d) return false;
  return d <= cu;
}

/** Period-lock error line; closedUntil may be string from DB in some code paths. */
export function closedUntilLabel(closedUntil: unknown): string {
  const d = asDate(closedUntil);
  return d ? d.toISOString().slice(0, 10) : "(unknown)";
}
