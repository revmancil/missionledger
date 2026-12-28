/**
 * Checks as a PDF for pre-printed voucher stock on US letter paper. Only the filled-in parts are
 * drawn: the stock already carries the check number, bank details and signature line.
 *
 * All positions are in inches. A page has three panels; one is the check and the other two are
 * stubs. The offsets nudge everything to suit a particular printer and stock.
 */
import { jsPDF } from "jspdf";

export type CheckPosition = "TOP" | "MIDDLE" | "BOTTOM";

/**
 * Where each filled-in field starts, in inches from the top left of the check panel. `box` is the
 * outline drawn around it on the test page, relative to that point. The amount is right-aligned.
 */
export const CHECK_FIELDS = [
  { key: "date", label: "Date", x: 6.9, y: 0.85, width: 1.1, box: [-0.05, -0.2, 1.2, 0.27] },
  { key: "payee", label: "Payee", x: 1.0, y: 1.35, width: 5.4, box: [-0.05, -0.2, 5.45, 0.27] },
  { key: "amount", label: "Amount", x: 8.0, y: 1.35, width: 1.25, box: [-1.25, -0.2, 1.3, 0.27] },
  { key: "words", label: "Amount in words", x: 0.5, y: 1.73, width: 6.5, box: [-0.05, -0.2, 6.55, 0.27] },
  { key: "address", label: "Address", x: 1.0, y: 2.1, width: 3.5, box: [-0.05, -0.15, 3.6, 0.65] },
  { key: "memo", label: "Memo", x: 0.9, y: 2.9, width: 3.6, box: [-0.05, -0.2, 3.7, 0.27] },
] as const;

export type CheckFieldKey = (typeof CHECK_FIELDS)[number]["key"];

export interface CheckLayout {
  position: CheckPosition;
  /** Moves the whole page. */
  offsetX: number;
  offsetY: number;
  /** Moves single fields on the check, on top of the page nudge. */
  fields?: Partial<Record<CheckFieldKey, { x: number; y: number }>>;
  /** False for stock that isn't used with window envelopes. */
  showAddress?: boolean;
}

export interface PrintableCheck {
  checkNumber: string;
  date: string;
  payee: string;
  address: string | null;
  amount: number;
  memo: string | null;
  stub: { description: string; amount: number }[];
  bankName?: string | null;
}

const ONES = [
  "", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve",
  "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen",
];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

function underThousand(n: number): string {
  const parts: string[] = [];
  if (n >= 100) parts.push(`${ONES[Math.floor(n / 100)]} Hundred`);
  const rest = n % 100;
  if (rest >= 20) parts.push(TENS[Math.floor(rest / 10)] + (rest % 10 ? `-${ONES[rest % 10]}` : ""));
  else if (rest > 0) parts.push(ONES[rest]!);
  return parts.join(" ");
}

/** The legal amount line, e.g. "One Thousand Two Hundred Four and 05/100". */
export function amountInWords(amount: number): string {
  const total = Math.round(amount * 100);
  const dollars = Math.floor(total / 100);
  const cents = String(total % 100).padStart(2, "0");
  const groups: string[] = [];
  for (const [size, name] of [[1_000_000, " Million"], [1_000, " Thousand"], [1, ""]] as const) {
    const count = Math.floor(dollars / size) % 1000;
    if (count) groups.push(underThousand(count) + name);
  }
  return `${groups.join(" ") || "Zero"} and ${cents}/100`;
}

const figures = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usDate = (ymd: string) => `${ymd.slice(5, 7)}/${ymd.slice(8, 10)}/${ymd.slice(0, 4)}`;

/** "123 Main St, Irving, TX 75061" as it goes in an envelope window. */
export function addressLines(address: string | null): string[] {
  if (!address?.trim()) return [];
  const byLine = address.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (byLine.length > 1) return byLine.slice(0, 3);
  const parts = address.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length >= 3) return [parts.slice(0, -2).join(", "), parts.slice(-2).join(", ")];
  return parts;
}

const PANEL_TOPS: Record<CheckPosition, { check: number; stubs: number[] }> = {
  TOP: { check: 0, stubs: [3.5, 7] },
  MIDDLE: { check: 3.5, stubs: [0, 7] },
  BOTTOM: { check: 7, stubs: [0, 3.5] },
};

/** Writes text, shrinking it if needed so it can't run into the next field. */
function fit(doc: jsPDF, text: string, x: number, y: number, maxWidth: number, size: number, right = false): void {
  let points = size;
  doc.setFontSize(points);
  while (points > 6 && doc.getTextWidth(text) > maxWidth) doc.setFontSize(--points);
  doc.text(text, x, y, right ? { align: "right" } : undefined);
}

/** A field's starting point on the page, after the page nudge and its own adjustment. */
function place(layout: CheckLayout, key: CheckFieldKey) {
  const field = CHECK_FIELDS.find((f) => f.key === key)!;
  const own = layout.fields?.[key];
  const x = field.x + layout.offsetX + (own?.x ?? 0);
  const y = PANEL_TOPS[layout.position].check + field.y + layout.offsetY + (own?.y ?? 0);
  // Left-aligned fields moved to the right still have to end on the paper.
  const width = key === "amount" ? field.width : Math.max(0.5, Math.min(field.width, 8.4 - x));
  return { x, y, width, box: field.box };
}

function drawCheck(doc: jsPDF, c: PrintableCheck, layout: CheckLayout): void {
  doc.setFont("helvetica", "normal");
  const date = place(layout, "date");
  fit(doc, usDate(c.date), date.x, date.y, date.width, 11);
  const payee = place(layout, "payee");
  fit(doc, c.payee, payee.x, payee.y, payee.width, 11);
  const amount = place(layout, "amount");
  fit(doc, `**${figures(c.amount)}`, amount.x, amount.y, amount.width, 11, true);

  // Asterisks fill the rest of the line so nothing can be added to the amount.
  const line = place(layout, "words");
  doc.setFontSize(10);
  let words = `${amountInWords(c.amount)} `;
  while (doc.getTextWidth(`${words}*`) < line.width - 0.1) words += "*";
  fit(doc, words, line.x, line.y, line.width, 10);

  if (layout.showAddress !== false) {
    const address = place(layout, "address");
    doc.setFontSize(10);
    [c.payee, ...addressLines(c.address)].forEach((text, i) =>
      fit(doc, text, address.x, address.y + i * 0.17, address.width, 10),
    );
  }
  const memo = place(layout, "memo");
  if (c.memo) fit(doc, c.memo, memo.x, memo.y, memo.width, 10);
}

function drawStub(doc: jsPDF, c: PrintableCheck, x: number, y: number): void {
  doc.setFont("helvetica", "bold");
  fit(doc, c.payee, x + 0.5, y + 0.4, 4.6, 10);
  fit(doc, `Check ${c.checkNumber}    ${usDate(c.date)}`, x + 8.0, y + 0.4, 2.6, 10, true);
  doc.setFont("helvetica", "normal");
  const shown = c.stub.length > 12 ? c.stub.slice(0, 11) : c.stub;
  shown.forEach((line, i) => {
    fit(doc, line.description, x + 0.5, y + 0.72 + i * 0.18, 5.8, 9);
    fit(doc, figures(line.amount), x + 8.0, y + 0.72 + i * 0.18, 1.3, 9, true);
  });
  if (shown.length < c.stub.length) {
    fit(doc, `and ${c.stub.length - shown.length} more`, x + 0.5, y + 0.72 + shown.length * 0.18, 5.8, 9);
  }
  if (c.bankName) fit(doc, c.bankName, x + 0.5, y + 3.15, 4.5, 9);
  doc.setFont("helvetica", "bold");
  fit(doc, `Total $${figures(c.amount)}`, x + 8.0, y + 3.15, 2.5, 10, true);
}

function drawPage(doc: jsPDF, c: PrintableCheck, layout: CheckLayout): void {
  const panels = PANEL_TOPS[layout.position];
  drawCheck(doc, c, layout);
  for (const top of panels.stubs) drawStub(doc, c, layout.offsetX, top + layout.offsetY);
}

const newDoc = () => new jsPDF({ unit: "in", format: "letter", orientation: "portrait" });

/** One page per check, in the order given. */
export function checksPdf(checks: PrintableCheck[], layout: CheckLayout): jsPDF {
  const doc = newDoc();
  checks.forEach((c, i) => {
    if (i > 0) doc.addPage();
    drawPage(doc, c, layout);
  });
  return doc;
}

/**
 * A made-up check with the panels and fields outlined, to print on plain paper and hold against a
 * blank check before using real stock.
 */
export function alignmentPdf(layout: CheckLayout): jsPDF {
  const doc = newDoc();
  const sample: PrintableCheck = {
    checkNumber: "0000",
    date: "2000-01-31",
    payee: "SAMPLE ONLY - NOT A CHECK",
    address: "123 Sample Street, Anytown, TX 00000",
    amount: 1234.56,
    memo: "Alignment test",
    stub: [{ description: "Alignment test line", amount: 1234.56 }],
  };
  drawPage(doc, sample, layout);

  doc.setDrawColor(150);
  doc.setLineWidth(0.005);
  for (const edge of [3.5, 7]) doc.line(0, edge + layout.offsetY, 8.5, edge + layout.offsetY);
  for (const { key } of CHECK_FIELDS) {
    if (key === "address" && layout.showAddress === false) continue;
    const { x, y, box: [bx, by, bw, bh] } = place(layout, key);
    doc.rect(x + bx, y + by, bw, bh);
  }
  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  doc.text(
    "Print at Actual size (100%), not Fit to page. Hold this against a blank check in front of a window.",
    0.5,
    PANEL_TOPS[layout.position].stubs[0]! + 2.6,
  );
  doc.text(
    "If everything sits too far left or high, raise the nudge. If only one field is off, move that field. 0.1 inch is about one capital letter.",
    0.5,
    PANEL_TOPS[layout.position].stubs[0]! + 2.75,
  );
  return doc;
}
