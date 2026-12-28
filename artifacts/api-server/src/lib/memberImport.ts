/**
 * Reading a church's member list and deciding what each row would do. Pure: nothing here touches
 * the database, so the preview and the confirm step are guaranteed to reach the same decisions.
 */
import { findHeader, ImportFileError, text, type Cell, type Table } from "./qboFiles";
import { personKey } from "./giving";

export const STATUSES = ["MEMBER", "VISITOR", "FORMER", "GIVER"] as const;
export const HOUSEHOLD_ROLES = ["HEAD", "SPOUSE", "CHILD", "OTHER"] as const;
export type Status = (typeof STATUSES)[number];
export type HouseholdRole = (typeof HOUSEHOLD_ROLES)[number];

const MAX_PEOPLE = 5000;

const COLUMNS: Record<string, string[]> = {
  name: ["name", "fullname", "membername", "displayname", "individualname"],
  first: ["firstname", "first", "givenname"],
  last: ["lastname", "last", "surname"],
  email: ["email", "emailaddress", "primaryemail"],
  phone: ["mobilephone", "mobile", "cellphone", "cell", "phone", "phonenumber", "homephone"],
  address: ["address", "streetaddress", "mailingaddress", "homeaddress", "address1", "street"],
  address2: ["address2"],
  city: ["city"],
  state: ["state", "province", "st"],
  zip: ["zip", "zipcode", "postalcode"],
  status: ["status", "memberstatus", "membershipstatus", "membershiptype"],
  household: ["household", "householdname", "family", "familyname"],
  role: ["householdrole", "familyrole", "familyposition", "role"],
  birthDate: ["birthday", "birthdate", "dateofbirth", "dob"],
  joinDate: ["joindate", "datejoined", "membershipdate", "membersince"],
  baptismDate: ["baptismdate", "baptizeddate", "datebaptized", "baptism"],
  groups: ["groups", "group", "ministries", "ministry"],
  notes: ["notes", "note"],
};

export interface ImportRow {
  line: number;
  name: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  status: Status;
  /** Listed as inactive: still on the roll, not attending. */
  inactive: boolean;
  household: string | null;
  householdRole: HouseholdRole | null;
  birthDate: string | null;
  joinDate: string | null;
  baptismDate: string | null;
  groups: string[];
  notes: string | null;
  warnings: string[];
}

/** YYYY-MM-DD, or null if it isn't a real date. Two-digit years are read as the past. */
export function readDate(value: string, today = new Date()): string | null {
  let y: number, m: number, d: number;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(value);
  const us = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/.exec(value);
  if (iso) [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  else if (us) {
    [m, d, y] = [Number(us[1]), Number(us[2]), Number(us[3])];
    if (y < 100) y += y > today.getFullYear() % 100 ? 1900 : 2000;
  } else return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  if (y < 1900 || y > today.getFullYear() + 1) return null;
  return date.toISOString().slice(0, 10);
}

export function readStatus(value: string): Status {
  const v = value.toLowerCase();
  if (/non[\s-]*member/.test(v)) return "GIVER";
  if (/visit|guest|prospect/.test(v)) return "VISITOR";
  if (/former|transfer|deceased|removed/.test(v)) return "FORMER";
  if (/member|active/.test(v)) return "MEMBER";
  if (/giver|donor|friend/.test(v)) return "GIVER";
  return "MEMBER";
}

function readRole(value: string): HouseholdRole | null {
  const v = value.toLowerCase();
  if (!v) return null;
  if (/head|primary/.test(v)) return "HEAD";
  if (/spouse|wife|husband/.test(v)) return "SPOUSE";
  if (/child|son|daughter/.test(v)) return "CHILD";
  return "OTHER";
}

export function parseMemberList(table: Table): { rows: ImportRow[]; columns: string[] } {
  const header = findHeader(table, COLUMNS, ["name"]) ?? findHeader(table, COLUMNS, ["first", "last"]);
  if (!header) {
    throw new ImportFileError("We couldn't find a name column. The file needs a \"Name\" column, or \"First Name\" and \"Last Name\".");
  }
  const { cols } = header;
  const rows: ImportRow[] = [];
  for (let r = header.index + 1; r < table.length; r++) {
    const cells: Cell[] = table[r]!;
    const at = (field: string) => (field in cols ? text(cells[cols[field]!]) : "");
    const name = (at("name") || `${at("first")} ${at("last")}`).replace(/\s+/g, " ").trim();
    if (!name) continue;
    const warnings: string[] = [];
    const date = (field: "birthDate" | "joinDate" | "baptismDate", label: string) => {
      const raw = at(field);
      const parsed = raw ? readDate(raw) : null;
      if (raw && !parsed) warnings.push(`${label} "${raw.slice(0, 20)}" isn't a date we can read, so it was left blank`);
      return parsed;
    };
    const cityLine = [at("city"), [at("state"), at("zip")].filter(Boolean).join(" ")].filter(Boolean).join(", ");
    const address = [at("address"), at("address2"), cityLine].filter(Boolean).join(", ");
    rows.push({
      line: r + 1,
      name: name.slice(0, 200),
      email: at("email").slice(0, 200) || null,
      phone: at("phone").slice(0, 50) || null,
      address: address.slice(0, 500) || null,
      status: readStatus(at("status")),
      inactive: /inactive/i.test(at("status")),
      household: at("household").slice(0, 200) || null,
      householdRole: readRole(at("role")),
      birthDate: date("birthDate", "Birthday"),
      joinDate: date("joinDate", "Join date"),
      baptismDate: date("baptismDate", "Baptism date"),
      groups: [...new Set(at("groups").split(/[;,|]/).map((g) => g.trim().slice(0, 100)).filter(Boolean))].slice(0, 30),
      notes: at("notes").slice(0, 2000) || null,
      warnings,
    });
    if (rows.length > MAX_PEOPLE) throw new ImportFileError(`That list has more than ${MAX_PEOPLE.toLocaleString("en-US")} people. Split it and import it in parts.`);
  }
  if (!rows.length) throw new ImportFileError("We found the column headings but no people under them.");
  return { rows, columns: Object.keys(cols) };
}

export interface ExistingPerson {
  id: string;
  name: string;
  email: string | null;
  birthDate: string | null;
}

export type Decision =
  | { action: "NEW"; row: ImportRow; sameName: boolean }
  | { action: "UPDATE"; row: ImportRow; personId: string }
  | { action: "SKIP"; row: ImportRow; reason: string };

const same = (a: string | null, b: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const differ = (a: string | null, b: string | null) => !!a && !!b && a.toLowerCase() !== b.toLowerCase();

export function planImport(rows: ImportRow[], existing: ExistingPerson[]): Decision[] {
  const byName = new Map<string, ExistingPerson[]>();
  for (const p of existing) {
    const key = personKey(p.name);
    byName.set(key, [...(byName.get(key) ?? []), p]);
  }
  const seen = new Map<string, ImportRow[]>();
  const claimed = new Set<string>();

  return rows.map((row): Decision => {
    const key = personKey(row.name);
    const earlier = seen.get(key) ?? [];
    seen.set(key, [...earlier, row]);
    // Two people can share a name. A different birthday or email says they are not the same person.
    const repeat = earlier.find((e) => !differ(e.birthDate, row.birthDate) && !differ(e.email, row.email));
    if (repeat) return { action: "SKIP", row, reason: `Same person as line ${repeat.line}` };

    let matches = (byName.get(key) ?? []).filter((p) => !differ(p.birthDate, row.birthDate));
    if (matches.length > 1) {
      const narrowed = matches.filter((p) => same(p.email, row.email) || same(p.birthDate, row.birthDate));
      if (narrowed.length !== 1) return { action: "SKIP", row, reason: "Several people already have this name. Merge or edit them first." };
      matches = narrowed;
    }
    const match = matches[0];
    if (match && !claimed.has(match.id)) {
      claimed.add(match.id);
      return { action: "UPDATE", row, personId: match.id };
    }
    return { action: "NEW", row, sameName: (byName.get(key)?.length ?? 0) > 0 || earlier.length > 0 };
  });
}
