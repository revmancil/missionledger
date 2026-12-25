/**
 * Works out who needs a 1099 for a calendar year from the payments recorded in MissionLedger.
 *
 * Pure: the route loads the rows, this decides what they add up to. All money is in integer
 * cents internally so totals near the threshold are exact.
 */

export type Treatment = "AUTO" | "NEC" | "MISC_RENT" | "NOT_REQUIRED";
export const TREATMENTS: ReadonlySet<string> = new Set<Treatment>(["AUTO", "NEC", "MISC_RENT", "NOT_REQUIRED"]);

/** Reasons a person can give for leaving a payment out of a vendor's total. */
export const EXCLUSION_REASONS: ReadonlySet<string> = new Set(["CARD", "REIMBURSEMENT", "DUPLICATE", "OTHER"]);

export type Source = "TRANSACTION" | "EXPENSE" | "BILL_PAYMENT";
export const SOURCES: ReadonlySet<string> = new Set<Source>(["TRANSACTION", "EXPENSE", "BILL_PAYMENT"]);

export type Status =
  | "MISSING_W9"      // over the threshold, no W-9 on file
  | "MISSING_TAX_ID"  // over the threshold, W-9 on file but no SSN/EIN entered
  | "REVIEW"          // over the threshold, but the W-9 doesn't settle whether a form is owed
  | "READY"           // over the threshold, W-9 and SSN/EIN on file
  | "CLOSE"           // not over yet, but at least three quarters of the way
  | "UNDER"
  | "NOT_REQUIRED";

const CORPORATIONS = new Set(["C_CORP", "S_CORP", "LLC_C", "LLC_S"]);
const NEEDS_JUDGMENT = new Set(["TRUST_ESTATE", "OTHER"]);

/**
 * $600 for payments made before 2026; $2,000 for payments made in 2026 (P.L. 119-21), indexed
 * for inflation from 2027. Until the IRS publishes an indexed figure here, later years use
 * $2,000 and are marked provisional.
 */
export function thresholdFor(year: number): { dollars: number; provisional: boolean } {
  if (year <= 2025) return { dollars: 600, provisional: false };
  return { dollars: 2000, provisional: year >= 2027 };
}

/** Comparison key for a payee or vendor name: case, punctuation and spacing don't matter. */
export function nameKey(name: string): string {
  return name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export interface VendorInput {
  id: string;
  name: string;
  treatment: Treatment;
  w9Classification: string | null;
  hasTaxId: boolean;
}

/** One payment out, or one line of a split payment. */
export interface PaymentInput {
  source: Source;
  recordId: string;
  date: string; // YYYY-MM-DD
  description: string;
  amount: number; // dollars, positive for money paid out
  /** The vendor recorded on the payment (or split line) itself, if any. */
  vendorId: string | null;
  /** Bank register payee, used to match imported payments to a vendor. Null for expenses and bills. */
  payee: string | null;
  fromCardAccount: boolean;
  /** Known for payments brought in from bank statements: a card purchase or a transfer. */
  lineKind?: "CARD" | "TRANSFER" | null;
}

export interface PayeeRuleInput {
  key: string;
  payee: string;
  /** Null means "not a 1099 payee". */
  vendorId: string | null;
}

export interface ExclusionInput {
  source: Source;
  recordId: string;
  vendorId: string;
  reason: string;
}

export interface PaymentLine {
  source: Source;
  recordId: string;
  date: string;
  description: string;
  amount: number;
  /** Why this payment is left out of the total, or null if it counts. CARD_ACCOUNT is automatic. */
  excluded: string | null;
  possibleDuplicate: boolean;
}

export interface VendorResult {
  id: string;
  name: string;
  treatment: Treatment;
  w9Classification: string | null;
  hasTaxId: boolean;
  total: number;
  paymentCount: number;
  possibleDuplicates: number;
  status: Status;
  payments: PaymentLine[];
}

export interface UnmatchedPayee {
  key: string;
  payee: string;
  total: number;
  paymentCount: number;
  suggestedVendorId: string | null;
}

export interface Report {
  vendors: VendorResult[];
  unmatchedPayees: UnmatchedPayee[];
  /** Expenses and bill payments with no vendor on them: they can't be counted for anybody. */
  noVendor: { count: number; total: number };
  /** Bank payments with no vendor that aren't offered for matching. */
  skipped: Record<"cards" | "transfers", { count: number; total: number }>;
}

const toCents = (dollars: number) => Math.round(dollars * 100);
const DAY_MS = 86_400_000;

function statusFor(v: VendorInput, totalCents: number, thresholdCents: number): Status {
  if (v.treatment === "NOT_REQUIRED") return "NOT_REQUIRED";
  if (v.treatment === "AUTO" && v.w9Classification && CORPORATIONS.has(v.w9Classification)) return "NOT_REQUIRED";
  if (totalCents >= thresholdCents) {
    if (!v.w9Classification) return "MISSING_W9";
    if (v.treatment === "AUTO" && NEEDS_JUDGMENT.has(v.w9Classification)) return "REVIEW";
    if (!v.hasTaxId) return "MISSING_TAX_ID";
    return "READY";
  }
  return totalCents > 0 && totalCents * 4 >= thresholdCents * 3 ? "CLOSE" : "UNDER";
}

/**
 * The same payment is easily recorded twice: entered as an expense or bill payment, then
 * imported from the bank. Flag counted payments of the same amount, within a week, from
 * different places. They are only flagged; a person decides.
 */
function flagPossibleDuplicates(lines: PaymentLine[]): void {
  const counted = lines.filter((l) => !l.excluded);
  const register = counted.filter((l) => l.source === "TRANSACTION");
  const used = new Set<PaymentLine>();
  for (const other of counted) {
    if (other.source === "TRANSACTION") continue;
    const match = register.find(
      (t) =>
        !used.has(t) &&
        toCents(t.amount) === toCents(other.amount) &&
        Math.abs(Date.parse(t.date) - Date.parse(other.date)) <= 7 * DAY_MS,
    );
    if (match) {
      used.add(match);
      match.possibleDuplicate = true;
      other.possibleDuplicate = true;
    }
  }
}

function suggestVendor(key: string, vendors: { id: string; key: string }[]): string | null {
  const exact = vendors.find((v) => v.key === key);
  if (exact) return exact.id;
  // "ACH MACON LAWN CARE 0412" should suggest "Macon Lawn Care". Whole words only, and only
  // when exactly one vendor fits, so a suggestion is never a coin toss.
  const padded = ` ${key} `;
  const contained = vendors.filter((v) => v.key.length >= 4 && padded.includes(` ${v.key} `));
  return contained.length === 1 ? contained[0].id : null;
}

export function buildReport(
  year: number,
  vendors: VendorInput[],
  payments: PaymentInput[],
  payeeRules: PayeeRuleInput[],
  exclusions: ExclusionInput[],
): Report {
  const vendorIds = new Set(vendors.map((v) => v.id));
  const rules = new Map(payeeRules.map((r) => [r.key, r.vendorId]));
  const excludedBy = new Map(exclusions.map((e) => [`${e.source}|${e.recordId}|${e.vendorId}`, e.reason]));

  // vendor id -> payment record -> line. Several split lines of one register payment to the
  // same vendor are one payment.
  const byVendor = new Map<string, Map<string, PaymentLine & { cents: number }>>();
  const unmatched = new Map<string, { payee: string; cents: number; records: Set<string> }>();
  let noVendorCents = 0;
  const noVendorRecords = new Set<string>();
  const skippedCards = { cents: 0, records: new Set<string>() };
  const skippedTransfers = { cents: 0, records: new Set<string>() };
  const tally = (s: typeof skippedCards) => ({ count: s.records.size, total: s.cents / 100 });

  for (const p of payments) {
    const cents = toCents(p.amount);
    let vendorId = p.vendorId && vendorIds.has(p.vendorId) ? p.vendorId : null;
    const key = p.payee ? nameKey(p.payee) : "";
    if (!vendorId && key) {
      const ruled = rules.get(key);
      if (ruled === null && rules.has(key)) continue;
      if (ruled && vendorIds.has(ruled)) vendorId = ruled;
    }

    if (!vendorId) {
      if (p.fromCardAccount) continue;
      // Card companies report card purchases, and a transfer pays nobody. Counted apart so the
      // page can say what it left out.
      if (p.lineKind) {
        const skipped = p.lineKind === "CARD" ? skippedCards : skippedTransfers;
        skipped.cents += cents;
        skipped.records.add(p.recordId);
        continue;
      }
      if (p.source === "TRANSACTION" && key) {
        const group = unmatched.get(key) ?? { payee: p.payee!.trim(), cents: 0, records: new Set<string>() };
        group.cents += cents;
        group.records.add(p.recordId);
        unmatched.set(key, group);
      } else {
        noVendorCents += cents;
        noVendorRecords.add(`${p.source}|${p.recordId}`);
      }
      continue;
    }

    const recordKey = `${p.source}|${p.recordId}`;
    const lines = byVendor.get(vendorId) ?? new Map();
    byVendor.set(vendorId, lines);
    const line = lines.get(recordKey);
    if (line) {
      line.cents += cents;
      line.amount = line.cents / 100;
    } else {
      lines.set(recordKey, {
        source: p.source,
        recordId: p.recordId,
        date: p.date,
        description: p.description,
        cents,
        amount: cents / 100,
        excluded: p.fromCardAccount
          ? "CARD_ACCOUNT"
          : p.lineKind === "CARD"
            ? "CARD_PURCHASE"
            : (excludedBy.get(`${p.source}|${p.recordId}|${vendorId}`) ?? null),
        possibleDuplicate: false,
      });
    }
  }

  const thresholdCents = toCents(thresholdFor(year).dollars);
  const results: VendorResult[] = vendors.map((v) => {
    const lines = [...(byVendor.get(v.id)?.values() ?? [])].sort((a, b) => a.date.localeCompare(b.date));
    flagPossibleDuplicates(lines);
    const counted = lines.filter((l) => !l.excluded);
    const totalCents = counted.reduce((sum, l) => sum + l.cents, 0);
    return {
      ...v,
      total: totalCents / 100,
      paymentCount: counted.length,
      possibleDuplicates: counted.filter((l) => l.possibleDuplicate && l.source !== "TRANSACTION").length,
      status: statusFor(v, totalCents, thresholdCents),
      payments: lines.map(({ cents: _cents, ...line }) => line),
    };
  });

  const vendorKeys = vendors.map((v) => ({ id: v.id, key: nameKey(v.name) }));
  const unmatchedPayees: UnmatchedPayee[] = [...unmatched.entries()]
    .map(([key, g]) => ({
      key,
      payee: g.payee,
      total: g.cents / 100,
      paymentCount: g.records.size,
      suggestedVendorId: suggestVendor(key, vendorKeys),
    }))
    .sort((a, b) => b.total - a.total || a.payee.localeCompare(b.payee));

  return {
    vendors: results,
    unmatchedPayees,
    noVendor: { count: noVendorRecords.size, total: noVendorCents / 100 },
    skipped: { cards: tally(skippedCards), transfers: tally(skippedTransfers) },
  };
}
