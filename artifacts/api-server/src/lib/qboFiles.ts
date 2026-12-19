/**
 * Reading the spreadsheets QuickBooks Online exports (Excel .xlsx, or the same thing saved as .csv).
 *
 * Nothing here touches the database. The importers work on the plain table of cells returned by
 * readTable(), which keeps them easy to test and means a bad file can only ever produce an error.
 */

export type Cell = string | number | boolean | Date | null;
export type Table = Cell[][];

export class ImportFileError extends Error {}

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_ROWS = 250_000;

/** Decodes the `fileBase64` a browser sends (with or without a data: prefix). */
export function decodeUpload(fileBase64: unknown): Buffer {
  if (typeof fileBase64 !== "string" || fileBase64.length === 0) {
    throw new ImportFileError("Choose the file exported from QuickBooks.");
  }
  const buffer = Buffer.from(fileBase64.replace(/^data:[^,]*,/, ""), "base64");
  if (buffer.length < 20) throw new ImportFileError("That file looks empty.");
  if (buffer.length > MAX_FILE_BYTES) throw new ImportFileError("That file is too large (10 MB maximum).");
  return buffer;
}

export async function readTable(buffer: Buffer): Promise<Table> {
  const isZip = buffer[0] === 0x50 && buffer[1] === 0x4b; // "PK": every .xlsx is a zip
  const isOldExcel = buffer[0] === 0xd0 && buffer[1] === 0xcf && buffer[2] === 0x11 && buffer[3] === 0xe0;
  if (isOldExcel) {
    throw new ImportFileError("That is an old-format Excel file (.xls). Open it in Excel and save it as .xlsx, then try again.");
  }
  let rows: Table;
  if (isZip) {
    try {
      const { readSheet } = await import("read-excel-file/node");
      rows = (await readSheet(buffer)) as Table;
    } catch {
      throw new ImportFileError("We couldn't read that Excel file. Export it from QuickBooks again and try once more.");
    }
  } else {
    rows = parseCsv(decodeText(buffer));
  }
  if (rows.length > MAX_ROWS) throw new ImportFileError("That file has too many rows to import in one go.");
  return rows;
}

/** Some banks download CSV as UTF-16 ("Unicode" in Excel), with or without the marker bytes. */
export function decodeText(buffer: Buffer): string {
  const bigEndian = buffer[0] === 0xfe && buffer[1] === 0xff;
  const littleEndian = (buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[1] === 0 && buffer[3] === 0);
  let s: string;
  if (bigEndian) {
    const swapped = Buffer.from(buffer.subarray(0, buffer.length - (buffer.length % 2)));
    swapped.swap16();
    s = swapped.toString("utf16le");
  } else {
    s = buffer.toString(littleEndian ? "utf16le" : "utf8");
  }
  return s.replace(/^\uFEFF/, "");
}

/** A small RFC 4180 reader: quoted cells, doubled quotes, newlines inside quotes, CRLF or LF. */
export function parseCsv(text: string): Table {
  const rows: Table = [];
  let row: Cell[] = [];
  let cell = "";
  let quoted = false;
  let started = false; // the current cell has had any character (so `""` counts as a cell)
  const endCell = () => { row.push(cell); cell = ""; started = false; };
  const endRow = () => { endCell(); if (row.some((c) => c !== "")) rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && !started) { quoted = true; started = true; }
    else if (ch === ",") endCell();
    else if (ch === "\n") endRow();
    else if (ch === "\r") { if (text[i + 1] !== "\n") endRow(); }
    else { cell += ch; started = true; }
  }
  if (started || cell !== "" || row.length) endRow();
  return rows;
}

/** A cell as trimmed text. Dates come back as YYYY-MM-DD. */
export function text(c: Cell | undefined): string {
  if (c === null || c === undefined) return "";
  if (c instanceof Date) return c.toISOString().slice(0, 10);
  return String(c).replace(/ /g, " ").trim();
}

/** Lower-case letters and digits only, plus "#", so "Account #" and "Account" stay different. */
export function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9#]/g, "");
}

/** Plain name matching: ignores case, punctuation, spacing and a trailing company suffix such as "Inc." */
export function nameKey(s: string): string {
  return s
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\b(incorporated|inc|llc|l\.l\.c|ltd|co|corp|corporation|company)\b\.?/g, " ")
    .replace(/[^a-z0-9]/g, "");
}

/** The first row (within the top 40) that has a column matching each of the wanted names. */
export function findHeader(
  rows: Table,
  wanted: Record<string, string[]>,
  required: string[],
): { index: number; cols: Record<string, number> } | null {
  for (let r = 0; r < Math.min(rows.length, 40); r++) {
    const cells = rows[r].map((c) => norm(text(c)));
    const cols: Record<string, number> = {};
    for (const [field, aliases] of Object.entries(wanted)) {
      // Earlier aliases win: a "Vendor" column beats a "Company Name" column wherever they sit.
      for (const alias of aliases) {
        const at = cells.indexOf(alias);
        if (at >= 0) { cols[field] = at; break; }
      }
    }
    if (required.every((f) => f in cols)) return { index: r, cols };
  }
  return null;
}

/** "1,234.50", "(1,234.50)", "$12", "-3" or a plain number. Null for blank or not a number. */
export function money(c: Cell | undefined): number | null {
  if (c === null || c === undefined || c === "") return null;
  if (typeof c === "number") return Number.isFinite(c) ? c : null;
  let s = String(c).trim();
  if (s === "") return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
  s = s.replace(/[$,\s]/g, "");
  if (s.startsWith("-")) { negative = !negative; s = s.slice(1); }
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return negative ? -n : n;
}
