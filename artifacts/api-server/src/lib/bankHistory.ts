/**
 * Turning bank statement downloads into register history.
 *
 * The statements are the record of what actually happened at the bank, so the running balance on
 * them is used to prove nothing was lost or doubled. A QuickBooks "Transaction List by Vendor"
 * is optional and only adds who a check was to and what it was for.
 *
 * Pure functions; nothing here touches the database. All amounts are whole cents.
 */

import { ImportFileError, findHeader, money, nameKey, norm, text, type Table } from "./qboFiles";

export interface BankLine {
  date: string; // YYYY-MM-DD
  kind: string;
  description: string;
  debit: number;
  credit: number;
  balance: number;
}

export interface Statement {
  fileName: string;
  accountNumber: string | null;
  lines: BankLine[]; // oldest first
  opening: number;
  closing: number;
}

export interface History {
  lines: BankLine[]; // oldest first
  opening: number;
  closing: number;
  from: string;
  to: string;
  accountNumber: string | null;
}

export type LineType =
  | "CHECK" | "CARD_OUT" | "CARD_IN" | "ZELLE_IN" | "ZELLE_OUT" | "TRANSFER_IN" | "TRANSFER_OUT"
  | "COUNTER_IN" | "ELECTRONIC_IN" | "ELECTRONIC_OUT" | "OTHER_IN" | "OTHER_OUT";

export const LINE_TYPE_LABEL: Record<LineType, string> = {
  CHECK: "Checks",
  CARD_OUT: "Debit card purchases",
  CARD_IN: "Debit card refunds",
  ELECTRONIC_IN: "Electronic deposits (card processing, ACH)",
  COUNTER_IN: "Deposits made at the bank",
  ZELLE_IN: "Zelle received",
  ZELLE_OUT: "Zelle sent",
  ELECTRONIC_OUT: "Electronic payments (ACH, wire)",
  TRANSFER_IN: "Transfers in from other accounts",
  TRANSFER_OUT: "Transfers out to other accounts",
  OTHER_IN: "Other money in",
  OTHER_OUT: "Other money out (counter withdrawals, returned deposits, fees)",
};

export interface ClassifiedLine extends BankLine {
  type: LineType;
  direction: "IN" | "OUT";
  amount: number;
  checkNumber: string | null;
  payee: string;
  group: string; // lines from the same payee share this, so one choice can cover them
}

/** A line from a QuickBooks "Transaction List by Vendor". */
export interface VendorLine {
  vendor: string;
  date: string;
  type: string;
  num: string;
  memo: string;
  category: string; // "" when the check was split across categories
  cents: number; // negative is money out
}

export interface PlannedLine extends ClassifiedLine {
  vendor: string | null;
  category: string | null;
  memo: string | null;
  fromQuickBooks: boolean;
  /** Set when the match is only likely: the number QuickBooks has this payment under. */
  likelyNumber?: string;
  /** The date QuickBooks says the check was written. The line's own date is when it cleared. */
  writtenDate?: string;
}

const cents = (n: number) => Math.round(n * 100);

/** "1/3/2022", "01/03/2022" or an Excel date. Null for anything else. */
export function usDate(cell: unknown): string | null {
  if (cell instanceof Date) return Number.isNaN(cell.getTime()) ? null : cell.toISOString().slice(0, 10);
  const m = String(cell ?? "").trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  const [, mm, dd, yyyy] = m;
  const d = new Date(Date.UTC(+yyyy, +mm - 1, +dd));
  if (d.getUTCMonth() !== +mm - 1 || d.getUTCDate() !== +dd) return null;
  return d.toISOString().slice(0, 10);
}

function amountCell(cell: unknown): number | null {
  const s = cell === null || cell === undefined ? "" : String(cell).trim();
  if (s === "" || s === "-" || s === "--") return 0;
  const n = money(cell as never);
  return n === null ? null : cents(n);
}

const STATEMENT_COLUMNS = {
  date: ["postdate", "postingdate", "transactiondate", "date"],
  description: ["description", "payee", "memo"],
  debit: ["debit", "debits", "withdrawal", "withdrawals"],
  credit: ["credit", "credits", "deposit", "deposits"],
  balance: ["balance", "runningbalance"],
  kind: ["null", "type", "transactiontype"],
};

/** Do the running balances add up in this order? Returns the index of the first line that doesn't. */
function firstBreak(lines: BankLine[]): number {
  for (let i = 1; i < lines.length; i++) {
    if (lines[i - 1].balance + lines[i].credit - lines[i].debit !== lines[i].balance) return i;
  }
  return -1;
}

export function parseStatement(table: Table, fileName: string): Statement {
  const header = findHeader(table, STATEMENT_COLUMNS, ["date", "description", "debit", "credit", "balance"]);
  if (!header) {
    throw new ImportFileError(
      `${fileName}: this doesn't look like a bank account history. It needs Date, Description, Debit, Credit and Balance columns.`,
    );
  }
  const { cols } = header;
  let accountNumber: string | null = null;
  for (const row of table.slice(0, header.index)) {
    if (/^accountnumber/.test(norm(text(row[0])))) accountNumber = text(row[1]) || null;
  }

  const lines: BankLine[] = [];
  for (let r = header.index + 1; r < table.length; r++) {
    const row = table[r];
    const date = usDate(row[cols.date]);
    if (!date) continue; // blank and footer rows
    const debit = amountCell(row[cols.debit]);
    const credit = amountCell(row[cols.credit]);
    const balanceRaw = money(row[cols.balance]);
    if (debit === null || credit === null || balanceRaw === null) {
      throw new ImportFileError(`${fileName}: couldn't read the amounts on line ${r + 1}.`);
    }
    lines.push({
      date,
      kind: cols.kind === undefined ? "" : text(row[cols.kind]),
      description: text(row[cols.description]),
      debit: Math.abs(debit),
      credit: Math.abs(credit),
      balance: cents(balanceRaw),
    });
  }
  if (lines.length === 0) throw new ImportFileError(`${fileName}: no transactions found.`);

  // Banks list newest first or oldest first. The running balance says which.
  const reversed = [...lines].reverse();
  const newestFirst = lines[0].date > lines[lines.length - 1].date
    || (lines[0].date === lines[lines.length - 1].date && firstBreak(lines) >= 0);
  const ordered = newestFirst ? reversed : lines;
  const broken = firstBreak(ordered);
  if (broken >= 0) {
    throw new ImportFileError(
      `${fileName}: the running balance doesn't add up at ${ordered[broken].date}. A line may be missing from the download, or it was edited. Download it from the bank again.`,
    );
  }
  const first = ordered[0];
  return {
    fileName,
    accountNumber,
    lines: ordered,
    opening: first.balance - first.credit + first.debit,
    closing: ordered[ordered.length - 1].balance,
  };
}

const dollars = (c: number) => (c < 0 ? "-$" : "$") + (Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2 });

/** Puts several downloads end to end, refusing gaps, overlaps and a second bank account. */
export function combineStatements(statements: Statement[]): History {
  if (statements.length === 0) throw new ImportFileError("Choose at least one bank statement file.");
  const sorted = [...statements].sort((a, b) => a.lines[0].date.localeCompare(b.lines[0].date));
  const numbers = new Set(sorted.map((s) => s.accountNumber).filter(Boolean));
  if (numbers.size > 1) {
    throw new ImportFileError("These files are from different bank accounts. Import one account at a time.");
  }
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const next = sorted[i];
    const prevEnd = prev.lines[prev.lines.length - 1].date;
    if (next.lines[0].date <= prevEnd) {
      throw new ImportFileError(`${prev.fileName} and ${next.fileName} cover some of the same dates. Remove one of them.`);
    }
    if (next.opening !== prev.closing) {
      throw new ImportFileError(
        `Something is missing between ${prevEnd} and ${next.lines[0].date}: ${prev.fileName} ends at ${dollars(prev.closing)} but ${next.fileName} starts at ${dollars(next.opening)}.`,
      );
    }
  }
  const lines = sorted.flatMap((s) => s.lines);
  return {
    lines,
    opening: sorted[0].opening,
    closing: sorted[sorted.length - 1].closing,
    from: lines[0].date,
    to: lines[lines.length - 1].date,
    accountNumber: [...numbers][0] ?? null,
  };
}

const US_STATES = "AL|AK|AZ|AR|CA|CO|CT|DE|DC|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY";

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** A card line is "MERCHANT  phone-or-city  ST": keep the merchant. */
function cardMerchant(description: string): string {
  const s = squash(description)
    .replace(new RegExp(`\\s+(${US_STATES})$`), "")
    .replace(/\s+\+?1?[-.\s]?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b.*$/, "")
    .replace(/\s+\d{3}-\d{6,}.*$/, "")
    .replace(/#\s*\d+/g, "")
    .replace(/\*\S*\d\S*/g, "")
    .replace(/\b\d{4,}\b/g, "");
  return squash(s).split(" ").slice(0, 3).join(" ") || squash(description);
}

export function classify(line: BankLine): ClassifiedLine {
  const direction = line.debit > 0 ? "OUT" : "IN";
  const amount = direction === "OUT" ? line.debit : line.credit;
  const desc = squash(line.description);
  const kind = squash(line.kind);
  const check = desc.match(/^(?:CK|CHECK)\s*#\s*(\d+)\s*(.*)$/i);
  const checkNumber = check && Number(check[1]) > 0 ? String(Number(check[1])) : null;

  let type: LineType;
  let payee = desc;
  let group = desc;
  if (check) {
    type = direction === "OUT" ? "CHECK" : "OTHER_IN";
    payee = squash(check[2]) || (checkNumber ? `Check ${checkNumber}` : "Check");
    group = squash(check[2]) || "Checks with no name";
  } else if (/^\d{3,4}\s*-\s/.test(kind) || /check card/i.test(kind)) {
    type = direction === "OUT" ? "CARD_OUT" : "CARD_IN";
    group = cardMerchant(desc);
  } else if (/zelle/i.test(kind) || /\bZELLE\b/i.test(desc)) {
    type = direction === "OUT" ? "ZELLE_OUT" : "ZELLE_IN";
    const name = desc.replace(/^.*?\bZELLE\b\s*/i, "").replace(new RegExp(`\\s+(${US_STATES})$`), "");
    // What is left is "NAME CITY"; drop the city word when there is a name in front of it.
    const words = squash(name).split(" ");
    payee = squash(words.length > 2 ? words.slice(0, -1).join(" ") : name) || desc;
    group = payee;
  } else if (/transfer|xfer/i.test(kind) || /\bXFER\b/i.test(desc)) {
    type = direction === "OUT" ? "TRANSFER_OUT" : "TRANSFER_IN";
  } else if (direction === "IN" && /teller|^deposit$/i.test(kind)) {
    type = "COUNTER_IN";
  } else if (/ach|wire/i.test(kind)) {
    type = direction === "OUT" ? "ELECTRONIC_OUT" : "ELECTRONIC_IN";
    group = squash(desc.split(/\s*-/)[0]) || desc;
    payee = group;
  } else {
    type = direction === "OUT" ? "OTHER_OUT" : "OTHER_IN";
  }
  return { ...line, type, direction, amount, checkNumber, payee: payee || kind || "Bank transaction", group: `${direction}|${group.toUpperCase()}` };
}

// ─── QuickBooks vendor transaction list ──────────────────────────────────────

/**
 * "Transaction List by Vendor": a vendor's name on its own row, that vendor's lines under it,
 * then a "Total for …" row.
 */
export function parseVendorTransactions(table: Table, fileName: string): VendorLine[] {
  const header = findHeader(
    table,
    {
      date: ["date"], type: ["transactiontype"], num: ["num", "no"], memo: ["memo", "memodescription"],
      category: ["itemsplitaccount", "split", "splitaccount"], amount: ["amount"],
    },
    ["date", "type", "amount"],
  );
  if (!header) {
    throw new ImportFileError(`${fileName}: this doesn't look like a QuickBooks "Transaction List by Vendor".`);
  }
  const { cols } = header;
  const out: VendorLine[] = [];
  let vendor = "";
  for (let r = header.index + 1; r < table.length; r++) {
    const row = table[r];
    const first = text(row[0]);
    const date = usDate(row[cols.date]);
    if (date) {
      const amount = money(row[cols.amount]);
      if (!vendor || amount === null) continue;
      out.push({
        vendor,
        date,
        type: text(row[cols.type]),
        num: cols.num === undefined ? "" : text(row[cols.num]),
        memo: cols.memo === undefined ? "" : text(row[cols.memo]),
        category: cols.category === undefined ? "" : text(row[cols.category]),
        cents: cents(amount),
      });
    } else if (first && !/^total\b/i.test(first) && row.slice(1).every((c) => text(c) === "")) {
      vendor = /\bGMT\b/.test(first) ? "" : first;
    }
  }
  if (out.length === 0) throw new ImportFileError(`${fileName}: no transactions found.`);
  return out;
}

/** The same report run twice (or a one-vendor slice of it) must not count anything twice. */
export function mergeVendorLines(lists: VendorLine[][]): VendorLine[] {
  const counts = new Map<string, number>();
  const out: VendorLine[] = [];
  for (const list of lists) {
    const here = new Map<string, number>();
    for (const l of list) {
      const key = [l.vendor, l.date, l.type, l.num, l.cents, l.memo, l.category].join("\u0001");
      const n = (here.get(key) ?? 0) + 1;
      here.set(key, n);
      if (n > (counts.get(key) ?? 0)) { counts.set(key, n); out.push(l); }
    }
  }
  return out;
}

export interface MatchResult {
  lines: PlannedLine[];
  matched: number;
  quickBooksChecks: number;
  sameNumberDifferentAmount: number;
  neverCleared: number;
  likely: number;
}

/** One digit added or missing, such as check 14729 read as 1729. */
function oneDigitOff(a: string, b: string): boolean {
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return long.length - short.length === 1 && [...long].some((_, i) => long.slice(0, i) + long.slice(i + 1) === short);
}

const daysBetween = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000;

/**
 * When a check was written, going by QuickBooks. A check can't be written after it cleared, and
 * one dated more than a year before is more likely a typing mistake than a stale check.
 */
function writtenOn(quickBooks: string, cleared: string): string | undefined {
  const written = quickBooks < cleared ? quickBooks : cleared;
  return daysBetween(written, cleared) <= 365 ? written : undefined;
}

const nameWords = (name: string) => name.toUpperCase().replace(/&/g, "").split(/[^A-Z0-9]+/)
  .filter((w) => w.length > 0 && !["THE", "OF", "AND", "INC", "LLC", "PASTOR", "MR", "MRS", "MS", "DR", "REV"].includes(w));

/**
 * Whether the name the bank printed on a check can be the QuickBooks payee. Banks and
 * bookkeepers abbreviate differently, so a shared word, the start of one, or initials will do.
 */
export function namesAgree(bankName: string, vendor: string): boolean {
  const a = nameWords(bankName);
  const b = nameWords(vendor);
  const initials = (words: string[]) => words.map((w) => w[0]).join("");
  // "FGBC" for Full Gospel Baptist Church Fellowship: an abbreviation that starts the other's initials.
  const abbreviates = (short: string[], long: string[]) => short.length > 0 && short[0].length > 2 && initials(long).startsWith(short[0]);
  if (a.join("") === b.join("") || abbreviates(a, b) || abbreviates(b, a)) return true;
  return a.some((x) => b.some((y) => (x.length > 2 && x === y) || (x.length > 3 && y.length > 3 && x.slice(0, 4) === y.slice(0, 4))));
}

/** A check line the bank printed no name on is described only by its number. */
const UNNAMED_CHECK = /^Check( \d+)?$/;

/**
 * Pairs checks left over after exact matching. The amount must be identical, the check must have
 * cleared no more than 90 days after it was written, and the numbers must look like a slip: one
 * digit added or missing, or no more than 10 apart. A name printed on the bank's line must agree
 * with the payee. Each side is used once, best pairs first.
 */
function pairLikely(lines: PlannedLine[], unused: VendorLine[]): Array<{ line: PlannedLine; check: VendorLine }> {
  const open = new Map<number, PlannedLine[]>(); // amount -> unmatched bank checks
  for (const l of lines) {
    if (l.direction !== "OUT" || !l.checkNumber || l.fromQuickBooks) continue;
    open.set(l.amount, [...(open.get(l.amount) ?? []), l]);
  }
  const found: Array<{ line: PlannedLine; check: VendorLine; rank: number; apart: number; days: number }> = [];
  for (const check of unused) {
    const number = String(Number(check.num));
    for (const line of open.get(-check.cents) ?? []) {
      const days = daysBetween(check.date, line.date);
      if (line.checkNumber === number || days < -7 || days > 90) continue;
      if (!UNNAMED_CHECK.test(line.payee) && !namesAgree(line.payee, check.vendor)) continue;
      const apart = Math.abs(Number(line.checkNumber) - Number(number));
      const rank = oneDigitOff(line.checkNumber!, number) ? 0 : apart <= 10 ? 1 : null;
      if (rank !== null) found.push({ line, check, rank, apart, days: Math.abs(days) });
    }
  }
  found.sort((a, b) => a.rank - b.rank || a.apart - b.apart || a.days - b.days);
  const taken = new Set<object>();
  return found.filter((p) => {
    if (taken.has(p.line) || taken.has(p.check)) return false;
    taken.add(p.line);
    taken.add(p.check);
    return true;
  });
}

/**
 * Labels bank lines with what QuickBooks knows about them. An identical check number AND amount is
 * a match. A leftover check with the same amount under a slightly different number is labelled
 * too, and flagged as only likely. Where QuickBooks has nothing, the name written on the bank line
 * is used if it is one of the vendor names.
 */
export function matchToQuickBooks(
  lines: ClassifiedLine[],
  vendorLines: VendorLine[],
  knownVendorNames: string[],
): MatchResult {
  const byNumber = new Map<string, VendorLine[]>();
  const checks: VendorLine[] = [];
  for (const v of vendorLines) {
    if (!/check/i.test(v.type) || !/^\d+$/.test(v.num) || v.cents >= 0) continue;
    checks.push(v);
    const key = String(Number(v.num));
    byNumber.set(key, [...(byNumber.get(key) ?? []), v]);
  }

  const names = new Map<string, string>();
  for (const n of [...knownVendorNames, ...vendorLines.map((v) => v.vendor)]) {
    const key = nameKey(n);
    if (key && !names.has(key)) names.set(key, n);
  }

  const used = new Set<VendorLine>();
  let matched = 0;
  const differs: number[] = []; // positions of bank checks whose number is right but amount is not
  const planned = lines.map((line, position): PlannedLine => {
    const plain = { ...line, vendor: null, category: null, memo: null, fromQuickBooks: false };
    if (line.direction === "OUT" && line.checkNumber) {
      const candidates = (byNumber.get(line.checkNumber) ?? []).filter((v) => !used.has(v));
      // A check split across vendors or categories shows as several rows that add up to it.
      let hit = candidates.filter((v) => -v.cents === line.amount).slice(0, 1);
      if (hit.length === 0 && candidates.length > 1 && -candidates.reduce((n, v) => n + v.cents, 0) === line.amount) hit = candidates;
      if (hit.length > 0) {
        hit.forEach((v) => used.add(v));
        matched += hit.length;
        const one = <T,>(values: T[]): T | null => (new Set(values).size === 1 ? values[0] : null);
        return {
          ...plain,
          vendor: one(hit.map((v) => v.vendor)),
          category: one(hit.map((v) => v.category)) || null,
          memo: hit.map((v) => v.memo).filter(Boolean).join("; ") || null,
          payee: one(hit.map((v) => v.vendor)) ?? line.payee,
          fromQuickBooks: true,
          writtenDate: writtenOn(hit.map((v) => v.date).sort()[0], line.date),
        };
      }
      if (candidates.length > 0) differs.push(position);
    }
    // Card purchases are reported by the card processor, never on a 1099, so they aren't linked.
    if (line.direction === "OUT" && line.type !== "CARD_OUT") {
      const known = names.get(nameKey(line.payee));
      if (known) return { ...plain, vendor: known, payee: known };
    }
    return plain;
  });

  const likely = pairLikely(planned, checks.filter((v) => !used.has(v)));
  for (const { line, check } of likely) {
    used.add(check);
    Object.assign(line, {
      vendor: check.vendor, category: check.category || null, memo: check.memo || null,
      payee: check.vendor, fromQuickBooks: true, likelyNumber: String(Number(check.num)),
      writtenDate: writtenOn(check.date, line.date),
    });
  }

  const bankNumbers = new Set(lines.filter((l) => l.direction === "OUT" && l.checkNumber).map((l) => l.checkNumber));
  let neverCleared = 0;
  for (const [number, list] of byNumber) {
    if (!bankNumbers.has(number)) neverCleared += list.filter((v) => !used.has(v)).length;
  }

  return {
    lines: planned, matched, quickBooksChecks: checks.length,
    sameNumberDifferentAmount: differs.filter((i) => !planned[i].likelyNumber).length,
    neverCleared, likely: likely.length,
  };
}

// ─── Choosing accounts ───────────────────────────────────────────────────────

export interface MemoRule { contains: string; accountId: string }

export interface Choices {
  types: Partial<Record<LineType, string>>;
  categories: Record<string, string>; // QuickBooks category name -> account id
  payees: Record<string, string>; // group key -> account id
  memoRules: MemoRule[];
}

/** Most specific choice wins: this payee, then a memo rule, then the QuickBooks category, then the type. */
export function accountFor(line: PlannedLine, choices: Choices): string | null {
  const payee = choices.payees[line.group];
  if (payee) return payee;
  const haystack = `${line.memo ?? ""} ${line.description}`.toLowerCase();
  for (const rule of choices.memoRules) {
    if (rule.contains && haystack.includes(rule.contains.toLowerCase())) return rule.accountId;
  }
  if (line.category && choices.categories[line.category]) return choices.categories[line.category];
  return choices.types[line.type] ?? null;
}

/** Balance at the end of each month, from the bank's own running balance. */
export function monthEndBalances(lines: BankLine[]): Array<{ month: string; lines: number; in: number; out: number; balance: number }> {
  const out: Array<{ month: string; lines: number; in: number; out: number; balance: number }> = [];
  for (const l of lines) {
    const month = l.date.slice(0, 7);
    let last = out[out.length - 1];
    if (!last || last.month !== month) { last = { month, lines: 0, in: 0, out: 0, balance: 0 }; out.push(last); }
    last.lines++;
    last.in += l.credit;
    last.out += l.debit;
    last.balance = l.balance;
  }
  return out;
}
