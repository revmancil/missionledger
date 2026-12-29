/** A worksheet with each Form 941 line, to copy from. It is not the IRS form. */
import { jsPDF } from "jspdf";

export interface Lines941 {
  line1: number; line2: number; line3: number; line4: boolean;
  line5aWages: number; line5a: number; line5cWages: number; line5c: number; line5dWages: number; line5d: number;
  line5e: number; line6: number; line7: number; line10: number; line12: number; line13: number; line14: number; line15: number;
  months: number[];
}

export interface Employer {
  legalName: string; ein: string; street: string; city: string; state: string; zip: string;
}

const figures = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** [line, label, wages column, tax or amount column] */
export function rows941(l: Lines941): [string, string, string, string][] {
  return [
    ["1", "Employees paid for the period including the 12th", "", String(l.line1)],
    ["2", "Wages, tips and other compensation", "", figures(l.line2)],
    ["3", "Federal income tax withheld", "", figures(l.line3)],
    ["4", "No wages subject to Social Security or Medicare", "", l.line4 ? "Check the box" : "Leave blank"],
    ["5a", "Taxable Social Security wages × 0.124", figures(l.line5aWages), figures(l.line5a)],
    ["5c", "Taxable Medicare wages × 0.029", figures(l.line5cWages), figures(l.line5c)],
    ["5d", "Wages subject to Additional Medicare Tax × 0.009", figures(l.line5dWages), figures(l.line5d)],
    ["5e", "Total Social Security and Medicare taxes", "", figures(l.line5e)],
    ["6", "Total taxes before adjustments", "", figures(l.line6)],
    ["7", "Adjustment for fractions of cents", "", figures(l.line7)],
    ["10", "Total taxes after adjustments", "", figures(l.line10)],
    ["12", "Total taxes after adjustments and credits", "", figures(l.line12)],
    ["13", "Total deposits for this quarter", "", figures(l.line13)],
    ["14", "Balance due", "", figures(l.line14)],
    ["15a", "Overpayment", "", figures(l.line15)],
  ];
}

export function form941Worksheet(employer: Employer, year: number, quarter: number, lines: Lines941, due: string): jsPDF {
  const doc = new jsPDF({ unit: "in", format: "letter" });
  let y = 0.8;
  const bold = (on: boolean) => doc.setFont("helvetica", on ? "bold" : "normal");
  const right = (value: string, x: number) => doc.text(value, x, y, { align: "right" });
  const months = [["January", "February", "March"], ["April", "May", "June"], ["July", "August", "September"], ["October", "November", "December"]][quarter - 1]!;

  bold(true); doc.setFontSize(14); doc.text(`Form 941 worksheet, quarter ${quarter} of ${year}`, 0.75, y);
  bold(false); doc.setFontSize(10); y += 0.22;
  doc.text("Copy these figures to Form 941. This page is not the IRS form and isn't filed.", 0.75, y); y += 0.35;
  doc.text(`${employer.legalName}    EIN ${employer.ein || "(add it on the 1099s page)"}`, 0.75, y); y += 0.18;
  doc.text([employer.street, employer.city, `${employer.state} ${employer.zip}`].filter((s) => s.trim()).join(", "), 0.75, y); y += 0.18;
  doc.text(`Due ${due.slice(5, 7)}/${due.slice(8)}/${due.slice(0, 4)}`, 0.75, y); y += 0.4;

  bold(true); doc.text("Line", 0.75, y); right("Column 1", 6.4); right("Amount", 7.75);
  doc.setLineWidth(0.005); doc.line(0.75, y + 0.07, 7.75, y + 0.07); bold(false); y += 0.28;
  for (const [line, label, wages, amount] of rows941(lines)) {
    doc.text(line, 0.75, y); doc.text(label, 1.2, y); right(wages, 6.4); right(amount, 7.75); y += 0.24;
  }

  y += 0.25; bold(true); doc.text("Part 2: deposit schedule and tax liability", 0.75, y); bold(false); y += 0.26;
  if (lines.line12 < 2500) {
    doc.text("Line 12 is under $2,500: check the first box of line 16, unless $100,000 came due on any one day.", 0.75, y);
  } else {
    doc.text("Line 16: check \"monthly schedule depositor\" and enter:", 0.75, y); y += 0.24;
    months.forEach((name, i) => { doc.text(`Month ${i + 1} (${name})`, 1.2, y); right(figures(lines.months[i]!), 7.75); y += 0.22; });
    bold(true); doc.text("Total (equals line 12)", 1.2, y); right(figures(lines.line12), 7.75); bold(false);
  }
  y += 0.45;
  doc.text("Parts 3 to 5 (business changes, designee and signature) are completed by the church.", 0.75, y);
  return doc;
}
