/** Year-end giving statements for everyone, one PDF with each giver starting on a new page. */
import { jsPDF } from "jspdf";

export interface Statement {
  name: string;
  address: string | null;
  total: number;
  nonCash: number;
  gifts: { date: string; amount: number | null; type: string | null; fund: string | null }[];
}

const money = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const usDate = (ymd: string) => `${ymd.slice(5, 7)}/${ymd.slice(8, 10)}/${ymd.slice(0, 4)}`;
const TYPES: Record<string, string> = { CASH: "Cash", CHECK: "Check", ONLINE: "Online", IN_KIND: "Non-cash gift", OTHER: "Other" };

/** "123 Main St, Irving, TX 75061" on two lines, as an envelope reads it. */
function addressLines(address: string | null): string[] {
  const parts = (address ?? "").split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 3) return parts;
  return [parts.slice(0, -2).join(", "), parts.slice(-2).join(", ")];
}

export function statementsPdf(
  givers: Statement[],
  options: { organization: string; year: number; title: string; disclaimer: string },
): jsPDF {
  const doc = new jsPDF({ unit: "in", format: "letter" });
  const LEFT = 0.9, RIGHT = 7.6, BOTTOM = 10.2;
  doc.setLineWidth(0.01); // the default is in the page's units, which here would be a fifth of an inch

  givers.forEach((giver, index) => {
    if (index > 0) doc.addPage();
    let y = 1;
    const line = (value: string, size = 11, style: "normal" | "bold" = "normal", gap = 0.2) => {
      doc.setFont("helvetica", style);
      doc.setFontSize(size);
      doc.text(value, LEFT, y);
      y += gap;
    };
    const columns = () => {
      doc.setFont("helvetica", "bold");
      doc.setFontSize(10);
      doc.text("Date", LEFT, y);
      doc.text("Fund", LEFT + 1.2, y);
      doc.text("How given", LEFT + 4.2, y);
      doc.text("Amount", RIGHT, y, { align: "right" });
      y += 0.08;
      doc.line(LEFT, y, RIGHT, y);
      y += 0.2;
      doc.setFont("helvetica", "normal");
    };

    line(options.organization, 15, "bold", 0.28);
    line(`${options.year} ${options.title}`, 12, "normal", 0.55);
    line(giver.name, 11, "bold");
    for (const part of addressLines(giver.address)) line(part);
    y += 0.35;
    columns();

    for (const gift of giver.gifts) {
      if (y > BOTTOM) {
        doc.addPage();
        y = 1;
        line(`${giver.name}, continued`, 11, "bold", 0.35);
        columns();
      }
      doc.text(usDate(gift.date), LEFT, y);
      doc.text(doc.splitTextToSize(gift.fund ?? "General", 2.8)[0] as string, LEFT + 1.2, y);
      doc.text(gift.type ? TYPES[gift.type] ?? gift.type : "", LEFT + 4.2, y);
      doc.text(gift.amount === null ? "not valued" : money(gift.amount), RIGHT, y, { align: "right" });
      y += 0.2;
    }

    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);
    const footer = doc.splitTextToSize(
      [giver.nonCash ? "Non-cash gifts are listed without a value. The giver determines their value." : "", options.disclaimer]
        .filter(Boolean)
        .join(" "),
      RIGHT - LEFT,
    ) as string[];
    if (y + 0.6 + footer.length * 0.18 > BOTTOM + 0.4) {
      doc.addPage();
      y = 1;
    }
    doc.line(LEFT, y - 0.08, RIGHT, y - 0.08);
    y += 0.15;
    doc.setFont("helvetica", "bold");
    doc.setFontSize(11);
    doc.text(`Total for ${options.year}`, LEFT, y);
    doc.text(money(giver.total), RIGHT, y, { align: "right" });
    y += 0.45;
    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);
    doc.text(footer, LEFT, y, { lineHeightFactor: 1.3 });
  });
  return doc;
}
