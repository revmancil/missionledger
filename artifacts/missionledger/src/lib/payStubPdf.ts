/** Pay stubs as a PDF, one page per paycheck, with this pay and the year so far. */
import { jsPDF } from "jspdf";

export interface StubAmounts {
  base: number; overtime: number; extra: number; gross: number; housing: number; reimbursement: number;
  federalTax: number; socialSecurity: number; medicare: number; employerSocialSecurity: number;
  employerMedicare: number; retirement: number; health: number; otherDeduction: number; net: number;
}

export interface PayStub {
  employeeName: string;
  address: string;
  ssnOnFile: string | null;
  payDate: string;
  periodStart: string;
  periodEnd: string;
  checkNumber: string | null;
  amounts: StubAmounts;
  yearToDate: Partial<StubAmounts>;
}

const EARNINGS: [keyof StubAmounts, string][] = [
  ["base", "Pay"], ["overtime", "Overtime"], ["extra", "Extra pay"], ["housing", "Housing allowance"], ["reimbursement", "Reimbursement"],
];
const WITHHELD: [keyof StubAmounts, string][] = [
  ["federalTax", "Federal income tax"], ["socialSecurity", "Social Security"], ["medicare", "Medicare"],
  ["retirement", "403(b)"], ["health", "Health"], ["otherDeduction", "Other deduction"],
];
const EMPLOYER: [keyof StubAmounts, string][] = [
  ["employerSocialSecurity", "Social Security"], ["employerMedicare", "Medicare"],
];

const figures = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usDate = (ymd: string) => `${ymd.slice(5, 7)}/${ymd.slice(8, 10)}/${ymd.slice(0, 4)}`;

export function payStubsPdf(companyName: string, stubs: PayStub[]): jsPDF {
  const doc = new jsPDF({ unit: "in", format: "letter" });
  stubs.forEach((stub, page) => {
    if (page > 0) doc.addPage();
    let y = 0.8;
    const bold = (on: boolean) => doc.setFont("helvetica", on ? "bold" : "normal");
    const right = (value: string, x: number) => doc.text(value, x, y, { align: "right" });

    bold(true); doc.setFontSize(14); doc.text(companyName, 0.75, y);
    right("Pay stub", 7.75);
    bold(false); doc.setFontSize(10); y += 0.35;
    doc.text(stub.employeeName, 0.75, y);
    right(`Pay date ${usDate(stub.payDate)}`, 7.75); y += 0.18;
    if (stub.address) doc.text(stub.address, 0.75, y, { maxWidth: 4 });
    right(`Period ${usDate(stub.periodStart)} to ${usDate(stub.periodEnd)}`, 7.75); y += 0.18;
    if (stub.ssnOnFile) doc.text(`SSN ${stub.ssnOnFile.replace(/•/g, "*")}`, 0.75, y + 0.18);
    right(stub.checkNumber ? `Check ${stub.checkNumber}` : "Paid without a printed check", 7.75);
    y += 0.55;

    const section = (title: string, rows: [keyof StubAmounts, string][]) => {
      const shown = rows.filter(([key]) => stub.amounts[key] || stub.yearToDate[key]);
      if (!shown.length) return;
      bold(true); doc.text(title, 0.75, y); right("This pay", 6); right("Year to date", 7.75);
      doc.setLineWidth(0.005); doc.line(0.75, y + 0.07, 7.75, y + 0.07);
      bold(false); y += 0.26;
      for (const [key, label] of shown) {
        doc.text(label, 0.75, y); right(figures(stub.amounts[key] ?? 0), 6); right(figures(stub.yearToDate[key] ?? 0), 7.75);
        y += 0.19;
      }
      y += 0.2;
    };
    section("Earnings", EARNINGS);
    section("Taxes and deductions", WITHHELD);
    bold(true); doc.setFontSize(12);
    doc.text("Net pay", 0.75, y); right(`$${figures(stub.amounts.net)}`, 6); right(`$${figures(stub.yearToDate.net ?? 0)}`, 7.75);
    bold(false); doc.setFontSize(10); y += 0.45;
    section("Paid by the employer (not taken from your pay)", EMPLOYER);
  });
  return doc;
}
