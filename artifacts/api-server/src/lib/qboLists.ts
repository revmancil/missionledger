/**
 * QuickBooks "Account List" and "Vendor Contact List" exports: reading them and working out
 * what importing them would do. Pure functions; the route does the database work.
 */
import { type Table, findHeader, norm, nameKey, text } from "./qboFiles";

export type CoaType = "ASSET" | "LIABILITY" | "EQUITY" | "INCOME" | "EXPENSE";

// ─── Accounts ───────────────────────────────────────────────────────────────────────────

export interface QboAccount {
  /** Stable id for the row within this file (the full name with its parents). */
  key: string;
  fullName: string;
  name: string;
  parentKey: string | null;
  number: string | null;
  qboType: string;
  type: CoaType | null;
  description: string | null;
}

export function mapQboType(raw: string): CoaType | null {
  const t = raw.toLowerCase();
  if (!t) return null;
  if (/receivable|^bank|asset/.test(t)) return "ASSET";
  if (/payable|credit card|liabilit/.test(t)) return "LIABILITY";
  if (/equity/.test(t)) return "EQUITY";
  if (/income|revenue/.test(t)) return "INCOME";
  if (/expense|cost of goods/.test(t)) return "EXPENSE";
  return null;
}

const ACCOUNT_COLUMNS = {
  number: ["account#", "accountnumber", "acct#", "number", "no", "accountno"],
  name: ["account", "accountname", "name", "fullname"],
  type: ["type", "accounttype"],
  description: ["description"],
};

/** "1010 Checking" -> ["1010", "Checking"]. Numbers in front of a name are how QuickBooks shows them when numbering is on. */
function splitNumber(segment: string): { number: string | null; name: string } {
  const m = segment.match(/^(\d{2,8})\s*[-·:.]?\s+(\S.*)$/);
  return m ? { number: m[1], name: m[2].trim() } : { number: null, name: segment.trim() };
}

export function parseAccountList(rows: Table): { accounts: QboAccount[]; warnings: string[] } {
  const header = findHeader(rows, ACCOUNT_COLUMNS, ["name", "type"]);
  if (!header) {
    throw new Error("This doesn't look like a QuickBooks Account List. It needs an Account (or Name) column and a Type column.");
  }
  const { cols } = header;
  const warnings: string[] = [];
  const accounts: QboAccount[] = [];
  const seen = new Set<string>();

  for (const row of rows.slice(header.index + 1)) {
    const rawName = text(row[cols.name]);
    const qboType = text(row[cols.type]);
    if (!rawName || !qboType) continue; // title, blank and "Total" rows
    if (/^total\b/i.test(rawName)) continue;

    const segments = rawName.split(":").map((s) => s.trim()).filter(Boolean);
    const parts = segments.map(splitNumber);
    const leaf = parts[parts.length - 1];
    const columnNumber = cols.number === undefined ? "" : text(row[cols.number]);
    const number = (columnNumber || leaf.number || "").trim() || null;

    const fullName = parts.map((p) => p.name).join(":");
    if (seen.has(fullName.toLowerCase())) {
      warnings.push(`"${fullName}" appears more than once in the file; the first one is used.`);
      continue;
    }
    seen.add(fullName.toLowerCase());

    const type = mapQboType(qboType);
    if (!type) warnings.push(`"${fullName}" has the type "${qboType}", which we don't recognize, so it will be skipped.`);

    accounts.push({
      key: fullName.toLowerCase(),
      fullName,
      name: leaf.name,
      parentKey: parts.length > 1 ? parts.slice(0, -1).map((p) => p.name).join(":").toLowerCase() : null,
      number,
      qboType,
      type,
      description: cols.description === undefined ? null : text(row[cols.description]) || null,
    });
  }
  if (accounts.length === 0) throw new Error("No accounts were found in that file.");
  return { accounts, warnings };
}

export interface ExistingAccount { id: string; code: string; name: string; type: CoaType }

export interface AccountPlanRow {
  key: string;
  fullName: string;
  name: string;
  parentKey: string | null;
  number: string | null;
  qboType: string;
  type: CoaType | null;
  /** MATCH: use an account that's already here. CREATE: add it. SKIP: leave it out. */
  action: "MATCH" | "CREATE" | "SKIP";
  matchId: string | null;
  /** For CREATE: the code the new account will get. */
  code: string | null;
  note: string | null;
}

const CODE_BASE: Record<CoaType, number> = { ASSET: 1000, LIABILITY: 2000, EQUITY: 3000, INCOME: 4000, EXPENSE: 8000 };

export function isValidCode(code: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/.test(code);
}

/**
 * A code nobody is using yet. It goes a step of 10 above the highest one in that kind of account's
 * range (4000s for income, and so on). If that range is full, it takes the first gap in it.
 */
function freeCode(type: CoaType, taken: Set<string>): string {
  const base = CODE_BASE[type];
  const end = base + 1000;
  let max = base;
  for (const c of taken) {
    const n = Number(c);
    if (Number.isInteger(n) && n >= base && n < end && n > max) max = n;
  }
  for (let candidate = max + 10; candidate < end; candidate += 10) {
    if (!taken.has(String(candidate))) return String(candidate);
  }
  for (let candidate = base + 1; candidate < end; candidate++) {
    if (!taken.has(String(candidate))) return String(candidate);
  }
  let candidate = end;
  while (taken.has(String(candidate))) candidate++;
  return String(candidate);
}

/** "Checking" and "Checking Account" are close enough to be the same account; "Savings" and "Property" are not. */
function similarNames(a: string, b: string): boolean {
  const x = nameKey(a);
  const y = nameKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 4 && long.includes(short);
}

export function planAccounts(
  qbo: QboAccount[],
  existing: ExistingAccount[],
  /** QuickBooks account key -> the account it became in an earlier import. These win over guessing. */
  remembered: ReadonlyMap<string, string> = new Map(),
): { rows: AccountPlanRow[]; warnings: string[] } {
  const warnings: string[] = [];
  const takenCodes = new Set(existing.map((a) => a.code));
  const byCode = new Map(existing.map((a) => [a.code, a]));
  const byName = new Map<string, ExistingAccount[]>();
  for (const a of existing) {
    const k = nameKey(a.name);
    byName.set(k, [...(byName.get(k) ?? []), a]);
  }
  const claimed = new Set<string>(); // an existing account can only stand in for one QuickBooks account

  const rows: AccountPlanRow[] = [];
  for (const q of qbo) {
    const base: AccountPlanRow = {
      key: q.key, fullName: q.fullName, name: q.name, parentKey: q.parentKey, number: q.number,
      qboType: q.qboType, type: q.type, action: "SKIP", matchId: null, code: null, note: null,
    };
    if (!q.type) { rows.push({ ...base, note: `Unrecognized type "${q.qboType}"` }); continue; }

    let match: ExistingAccount | undefined;
    let note: string | null = null;

    const earlier = remembered.get(q.key);
    const earlierAccount = earlier ? existing.find((a) => a.id === earlier && a.type === q.type) : undefined;
    if (earlierAccount) {
      claimed.add(earlierAccount.id);
      rows.push({ ...base, action: "MATCH", matchId: earlierAccount.id, note: "Matched in an earlier import" });
      continue;
    }

    // A shared account number only counts if the names are alike too. Two charts that happen to
    // both use 1500 usually mean different things, and history posted to the wrong account is
    // hard to spot later.
    const sameCode = q.number ? byCode.get(q.number) : undefined;
    if (sameCode && sameCode.type === q.type && !claimed.has(sameCode.id) && similarNames(sameCode.name, q.name)) {
      match = sameCode;
      note = `Same account number (${sameCode.code}) and name`;
    } else {
      const candidates = (byName.get(nameKey(q.name)) ?? []).filter((a) => a.type === q.type && !claimed.has(a.id));
      if (candidates.length === 1) {
        match = candidates[0];
        note = "Same name";
      } else if (candidates.length > 1) {
        note = "Several accounts here have this name. Pick the right one.";
      }
    }
    if (sameCode && !match) {
      note = `Account number ${q.number} is already used by "${sameCode.name}", so this one gets a new number. Pick that account instead if they are the same.`;
    }

    if (match) {
      claimed.add(match.id);
      rows.push({ ...base, action: "MATCH", matchId: match.id, note });
      continue;
    }

    let code = q.number && isValidCode(q.number) && !takenCodes.has(q.number) ? q.number : freeCode(q.type, takenCodes);
    takenCodes.add(code);
    rows.push({ ...base, action: "CREATE", code, note });
  }
  return { rows, warnings };
}

// ─── Vendors ────────────────────────────────────────────────────────────────────────────

export interface QboVendor {
  key: string;
  name: string;
  email: string | null;
  phone: string | null;
  address: string | null;
}

const VENDOR_COLUMNS = {
  name: ["vendor", "vendorname", "displayname", "name", "companyname", "company"],
  email: ["email", "emails", "email address", "e-mail", "emailaddress"].map(norm),
  phone: ["phone", "phonenumbers", "phonenumber", "mobile", "phone numbers"].map(norm),
  address: ["address", "billingaddress", "billaddress", "streetaddress", "mailingaddress"],
};

export function parseVendorList(rows: Table): { vendors: QboVendor[]; warnings: string[] } {
  const header = findHeader(rows, VENDOR_COLUMNS, ["name"]);
  if (!header) {
    throw new Error("This doesn't look like a QuickBooks vendor list. It needs a Vendor (or Name) column.");
  }
  const { cols } = header;
  const warnings: string[] = [];
  const vendors: QboVendor[] = [];
  const seen = new Set<string>();
  for (const row of rows.slice(header.index + 1)) {
    const name = text(row[cols.name]).replace(/\s+/g, " ");
    if (!name || /^total\b/i.test(name)) continue;
    const key = nameKey(name);
    if (!key) continue;
    if (seen.has(key)) { warnings.push(`"${name}" appears more than once in the file; the first one is used.`); continue; }
    seen.add(key);
    const email = cols.email === undefined ? "" : text(row[cols.email]).split(/[;,\s]+/).find((e) => e.includes("@")) ?? "";
    const phone = cols.phone === undefined ? "" : text(row[cols.phone]).slice(0, 60);
    const address = cols.address === undefined ? "" : text(row[cols.address]).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(", ");
    vendors.push({ key, name: name.slice(0, 200), email: email || null, phone: phone || null, address: address ? address.slice(0, 400) : null });
  }
  if (vendors.length === 0) throw new Error("No vendors were found in that file.");
  return { vendors, warnings };
}

export interface VendorPlanRow extends QboVendor {
  /** CREATE adds it. EXISTS means a vendor with this name is already here and is left alone. */
  action: "CREATE" | "EXISTS";
  existingName: string | null;
}

export function planVendors(qbo: QboVendor[], existing: Array<{ id: string; name: string }>): VendorPlanRow[] {
  const byKey = new Map(existing.map((v) => [nameKey(v.name), v]));
  return qbo.map((v) => {
    const hit = byKey.get(v.key);
    return hit ? { ...v, action: "EXISTS" as const, existingName: hit.name } : { ...v, action: "CREATE" as const, existingName: null };
  });
}
