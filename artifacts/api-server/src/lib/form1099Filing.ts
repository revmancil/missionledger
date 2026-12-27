/**
 * Gets a year's 1099s ready to type into a filing service: what the organization has to say
 * about itself, and for each person or business who gets a form, what goes on it and what is
 * still missing.
 *
 * Pure: the route loads and decrypts, this decides.
 */
import type { VendorResult } from "./form1099";

export interface FilerDetails {
  legalName: string;
  ein: string;
  street: string;
  city: string;
  state: string;
  zip: string;
  contactName: string;
  phone: string;
  email: string;
}

const FILER_LABELS: Record<keyof FilerDetails, string> = {
  legalName: "Legal name",
  ein: "EIN",
  street: "Street address",
  city: "City",
  state: "State",
  zip: "ZIP code",
  contactName: "Contact person",
  phone: "Phone",
  email: "Email",
};

/** Email is the only one a filing can do without. */
const FILER_REQUIRED: (keyof FilerDetails)[] = ["legalName", "ein", "street", "city", "state", "zip", "contactName", "phone"];

const digitsOf = (value: string) => value.replace(/\D/g, "");

/** An SSN or EIN is nine digits, however it was typed. */
export function nineDigits(value: string): string | null {
  return /^[\d\s-]+$/.test(value) && digitsOf(value).length === 9 ? digitsOf(value) : null;
}

export function formatTin(digits: string, type: string | null): string {
  if (type === "SSN") return `${digits.slice(0, 3)}-${digits.slice(3, 5)}-${digits.slice(5)}`;
  if (type === "EIN") return `${digits.slice(0, 2)}-${digits.slice(2)}`;
  return digits;
}

/** What's wrong with what was typed. Blank is never wrong here: it's reported as missing. */
export function filerProblem(f: FilerDetails): string | null {
  if (f.ein && !nineDigits(f.ein)) return "An EIN has nine digits.";
  if (f.state && !/^[A-Za-z]{2}$/.test(f.state)) return "Use the two-letter state code, such as TX.";
  if (f.zip && !/^\d{5}(-?\d{4})?$/.test(f.zip)) return "A ZIP code has five or nine digits.";
  if (f.phone && digitsOf(f.phone).length !== 10) return "A phone number has ten digits, including the area code.";
  return null;
}

export function filerMissing(f: FilerDetails): string[] {
  const missing = FILER_REQUIRED.filter((k) => !f[k]).map((k) => FILER_LABELS[k]);
  if (f.ein && !nineDigits(f.ein)) missing.push("A nine-digit EIN");
  return missing;
}

/** A starting point from a one-line address like "12 Oak St, Dallas, TX 75201". */
export function splitAddress(address: string | null | undefined): Pick<FilerDetails, "street" | "city" | "state" | "zip"> {
  const line = (address ?? "").replace(/\s+/g, " ").trim();
  const match = /^(.+),\s*([^,]+),\s*([A-Za-z]{2})\.?,?\s+(\d{5}(?:-\d{4})?)$/.exec(line);
  return match
    ? { street: match[1].trim(), city: match[2].trim(), state: match[3].toUpperCase(), zip: match[4] }
    : { street: line, city: "", state: "", zip: "" };
}

/** January 31 after the tax year, moved off a weekend. Returned as YYYY-MM-DD. */
export function dueDate(year: number): string {
  const date = new Date(Date.UTC(year + 1, 0, 31));
  if (date.getUTCDay() === 6) date.setUTCDate(date.getUTCDate() + 2);
  if (date.getUTCDay() === 0) date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

export interface FilingW9 {
  legalName: string;
  businessName: string | null;
  tinType: string | null;
  street: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
}

/** The vendor's tax ID after decrypting. */
export type StoredTin = { kind: "none" } | { kind: "unreadable" } | { kind: "value"; value: string };

export interface FilingRecipient {
  vendorId: string;
  vendorName: string;
  form: "1099-NEC" | "1099-MISC";
  box: string;
  amount: number;
  name: string;
  businessName: string;
  tinType: string;
  /**
   * The SSN or EIN: last four digits only, unless the caller asked for the filing sheet. Not named
   * "taxId" because app.ts removes that key from every response.
   */
  tin: string;
  street: string;
  city: string;
  state: string;
  zip: string;
  /** Each of these has to be fixed before the form can be filed. */
  problems: string[];
  warnings: string[];
}

const GETS_A_FORM = new Set(["MISSING_W9", "MISSING_TAX_ID", "REVIEW", "READY"]);

export function filingRecipients(
  vendors: VendorResult[],
  w9s: Map<string, FilingW9>,
  tins: Map<string, StoredTin>,
  reveal: boolean,
): FilingRecipient[] {
  return vendors
    .filter((v) => GETS_A_FORM.has(v.status))
    .map((v): FilingRecipient => {
      const w9 = w9s.get(v.id);
      const stored = tins.get(v.id) ?? { kind: "none" };
      const problems: string[] = [];
      let shown = "";

      if (!w9) problems.push("No W-9 on file.");
      if (stored.kind === "none") {
        problems.push("No SSN or EIN entered.");
      } else if (stored.kind === "unreadable") {
        problems.push("The SSN or EIN can't be read. Type it in again.");
      } else {
        const digits = nineDigits(stored.value);
        if (!digits) problems.push("The SSN or EIN on file isn't nine digits.");
        else {
          shown = reveal ? formatTin(digits, w9?.tinType ?? null) : `••••${digits.slice(-4)}`;
          if (w9 && !w9.tinType) problems.push("The W-9 details don't say whether the number is an SSN or an EIN.");
        }
      }
      if (w9) {
        const blank = [
          !w9.street && "street",
          !w9.city && "city",
          !w9.state && "state",
          !w9.zip && "ZIP code",
        ].filter(Boolean);
        if (blank.length) problems.push(`The address is missing the ${blank.join(", ")}.`);
      }
      if (v.status === "REVIEW") {
        problems.push("Ask your accountant whether this one gets a 1099, then choose yes or no on the vendor list.");
      }

      const rent = v.treatment === "MISC_RENT";
      return {
        vendorId: v.id,
        vendorName: v.name,
        form: rent ? "1099-MISC" : "1099-NEC",
        box: rent ? "Box 1, Rents" : "Box 1, Nonemployee compensation",
        amount: v.total,
        name: w9?.legalName ?? v.name,
        businessName: w9?.businessName ?? "",
        tinType: w9?.tinType ?? "",
        tin: shown,
        street: w9?.street ?? "",
        city: w9?.city ?? "",
        state: w9?.state ?? "",
        zip: w9?.zip ?? "",
        problems,
        warnings: v.possibleDuplicates > 0 ? ["A payment may be counted twice. Check the amount."] : [],
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
