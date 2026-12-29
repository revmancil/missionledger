/** The Payroll page's tax tabs: what to deposit and when, and each quarter's Form 941. */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, ApiError, money, usDate, CARD, HEAD, SELECT } from "@/lib/payrollApi";
import { form941Worksheet, rows941, type Employer, type Lines941 } from "@/lib/form941Pdf";

interface Month {
  period: string; label: string; owed: number; paid: number; dueDate: string; status: "PAID" | "DUE" | "OVERDUE";
}
interface Deposit {
  id: string; period: string; label: string; amount: number; date: string; confirmation: string | null; bankStatus: string | null;
}
interface Quarter {
  quarter: number; due: string; extended: string; filedDate: string | null; hasTax: boolean; hasPay: boolean; lines: Lines941;
}
type Outside = Record<string, any> & { period: string; label: string };
interface Taxes {
  year: number;
  warnings: string[];
  booksDifference: number;
  employer: Employer;
  months: Month[];
  deposits: Deposit[];
  quarters: Quarter[];
  outside: Outside[];
}

const today = () => new Date().toLocaleDateString("en-CA");

function useTaxes(year: number) {
  return useQuery({ queryKey: ["payroll", "taxes", year], queryFn: () => api<Taxes>(`/api/payroll/taxes?year=${year}`) });
}

function YearPicker({ year, setYear }: { year: number; setYear: (y: number) => void }) {
  return (
    <label className="block text-sm">
      <span className="mb-1 block font-medium">Year</span>
      <select className={`${SELECT} !w-32`} value={year} onChange={(e) => setYear(Number(e.target.value))}>
        {[2029, 2028, 2027].map((y) => <option key={y} value={y}>{y}</option>)}
      </select>
    </label>
  );
}

function Notices({ data }: { data: Taxes }) {
  return (
    <>
      {data.warnings.map((w) => <p key={w} className="text-sm text-destructive">{w}</p>)}
      {Math.abs(data.booksDifference) >= 0.005 && (
        <p className="text-sm text-destructive">
          Payroll Taxes Payable in the books is {money(Math.abs(data.booksDifference))} {data.booksDifference > 0 ? "higher" : "lower"} than
          payroll accounts for. Something else was posted to it, or it started with a balance. Ask your bookkeeper to check the account.
        </p>
      )}
    </>
  );
}

const defaultYear = () => Math.max(new Date().getFullYear(), 2027);

// ── Deposits ────────────────────────────────────────────────────────────────

export function DepositsTab() {
  const queries = useQueryClient();
  const [year, setYear] = useState(defaultYear);
  const { data, error } = useTaxes(year);
  const [form, setForm] = useState<{ period: string; amount: string; date: string; confirmation: string } | null>(null);

  const record = useMutation({
    mutationFn: async () => {
      const send = (confirmOver: boolean) => api<{ warnings: string[] }>("/api/payroll/taxes/deposits", "POST", { ...form, confirmOver });
      try {
        return await send(false);
      } catch (e) {
        if (e instanceof ApiError && e.code === "OVER" && confirm(e.message)) return send(true);
        throw e;
      }
    },
    onSuccess: (done) => {
      setForm(null);
      queries.invalidateQueries();
      toast.success("Deposit recorded.");
      done.warnings.forEach((w) => toast.warning(w, { duration: 10000 }));
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const cancel = useMutation({
    mutationFn: (id: string) => api("/api/payroll/taxes/deposits/void", "POST", { id }),
    onSuccess: () => { toast.success("Voided."); queries.invalidateQueries(); },
    onError: (e: Error) => toast.error(e.message),
  });
  const set = (key: string, value: string) => setForm((f) => ({ ...f!, [key]: value }));

  return (
    <div className="space-y-3">
      <YearPicker year={year} setYear={(y) => { setYear(y); setForm(null); }} />
      {error && <p className="text-sm text-destructive">{(error as Error).message}</p>}
      {data && (
        <>
          <Notices data={data} />
          <p className="text-sm text-muted-foreground">
            Pay the IRS yourself through EFTPS, then record the payment here. MissionLedger doesn't send money.
          </p>
          <div className={`${CARD} overflow-x-auto !p-0`}>
            <table className="w-full text-sm">
              <thead><tr className={HEAD}><th className="p-3">Taxes for</th><th className="p-3 text-right">Owed</th><th className="p-3 text-right">Deposited</th><th className="p-3">Due</th><th className="p-3"></th></tr></thead>
              <tbody>
                {data.months.map((m) => (
                  <tr key={m.period} className="border-b border-border last:border-0">
                    <td className="p-3">{m.label}</td>
                    <td className="p-3 text-right tabular-nums">{money(m.owed)}</td>
                    <td className="p-3 text-right tabular-nums">{money(m.paid)}</td>
                    <td className={`p-3 ${m.status === "OVERDUE" ? "font-semibold text-destructive" : ""}`}>
                      {m.status === "PAID" ? "Paid" : `${m.status === "OVERDUE" ? "Overdue since " : ""}${usDate(m.dueDate)}`}
                    </td>
                    <td className="p-3 text-right">
                      {m.status !== "PAID" && (
                        <Button size="sm" variant="outline"
                          onClick={() => setForm({ period: m.period, amount: (m.owed - m.paid).toFixed(2), date: today(), confirmation: "" })}>
                          Record deposit
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
                {!data.months.length && <tr><td colSpan={5} className="p-4 text-muted-foreground">No payroll taxes for {year} yet.</td></tr>}
              </tbody>
            </table>
          </div>

          {form && (
            <div className={`${CARD} grid gap-3 sm:grid-cols-4`}>
              <p className="font-semibold sm:col-span-4">
                Deposit for {data.months.find((m) => m.period === form.period)?.label}
              </p>
              <label className="text-sm">Amount paid<Input type="number" min={0} step="0.01" value={form.amount} onChange={(e) => set("amount", e.target.value)} /></label>
              <label className="text-sm">Date paid<Input type="date" value={form.date} onChange={(e) => set("date", e.target.value)} /></label>
              <label className="text-sm sm:col-span-2">EFTPS confirmation number<Input value={form.confirmation} onChange={(e) => set("confirmation", e.target.value)} /></label>
              <div className="flex gap-2 sm:col-span-4">
                <Button disabled={record.isPending} onClick={() => record.mutate()}>Record deposit</Button>
                <Button variant="outline" onClick={() => setForm(null)}>Cancel</Button>
              </div>
            </div>
          )}

          {!!data.deposits.length && (
            <div className={`${CARD} overflow-x-auto !p-0`}>
              <table className="w-full text-sm">
                <thead><tr className={HEAD}><th className="p-3">Paid</th><th className="p-3">For</th><th className="p-3">Confirmation</th><th className="p-3 text-right">Amount</th><th className="p-3"></th></tr></thead>
                <tbody>
                  {data.deposits.map((d) => (
                    <tr key={d.id} className="border-b border-border last:border-0">
                      <td className="p-3">{usDate(d.date)}</td>
                      <td className="p-3">{d.label}</td>
                      <td className="p-3">{d.confirmation ?? ""}</td>
                      <td className="p-3 text-right tabular-nums">{money(d.amount)}</td>
                      <td className="p-3 text-right">
                        <Button size="sm" variant="ghost" disabled={cancel.isPending}
                          onClick={() => confirm(`Void the ${money(d.amount)} deposit record? This doesn't get the money back from the IRS.`) && cancel.mutate(d.id)}>
                          Void
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ── Form 941 ────────────────────────────────────────────────────────────────

const OUTSIDE_FIELDS = [
  ["wages", "Wages (box 1 kind)"], ["federalTax", "Income tax withheld"], ["socialSecurityWages", "Social Security wages"],
  ["medicareWages", "Medicare wages"], ["additionalMedicareWages", "Wages over $200,000 (Additional Medicare)"],
  ["deposited", "Already deposited for this month"],
] as const;

function OutsidePayCard({ data }: { data: Taxes }) {
  const queries = useQueryClient();
  const [form, setForm] = useState<Record<string, any> | null>(null);
  const open = (period: string) => setForm({ ...(data.outside.find((o) => o.period === period) ?? {}), period });
  const save = useMutation({
    mutationFn: () => api("/api/payroll/taxes/outside", "PUT", form),
    onSuccess: () => { setForm(null); toast.success("Saved."); queries.invalidateQueries({ queryKey: ["payroll"] }); },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <details className={CARD}>
      <summary className="cursor-pointer text-sm font-semibold">
        Pay made outside MissionLedger{data.outside.length ? ` (${data.outside.map((o) => o.label).join(", ")})` : ""}
      </summary>
      <div className="mt-3 space-y-3 text-sm">
        <p className="text-muted-foreground">
          If anyone was paid in {data.year} without going through this page, enter that month's totals so Form 941 includes
          them. These don't post to the books; have your bookkeeper record them.
        </p>
        <label className="block">
          <span className="mb-1 block font-medium">Month</span>
          <select className={`${SELECT} !w-56`} value={form?.period ?? ""} onChange={(e) => (e.target.value ? open(e.target.value) : setForm(null))}>
            <option value="">Choose</option>
            {Array.from({ length: 12 }, (_, i) => `${data.year}-${String(i + 1).padStart(2, "0")}`).map((p) => (
              <option key={p} value={p}>{new Date(`${p}-15T12:00:00`).toLocaleString("en-US", { month: "long", year: "numeric" })}</option>
            ))}
          </select>
        </label>
        {form && (
          <div className="grid gap-3 sm:grid-cols-3">
            {OUTSIDE_FIELDS.map(([key, label]) => (
              <label key={key}>{label}
                <Input type="number" min={0} step="0.01" value={form[key] || ""} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
              </label>
            ))}
            {Number(form.period.slice(5)) % 3 === 0 && (
              <label>People paid for the period including the 12th (not counted here already)
                <Input type="number" min={0} value={form.employees || ""} onChange={(e) => setForm({ ...form, employees: e.target.value })} />
              </label>
            )}
            <div className="sm:col-span-3"><Button disabled={save.isPending} onClick={() => save.mutate()}>Save month</Button></div>
          </div>
        )}
      </div>
    </details>
  );
}

function QuarterCard({ data, q }: { data: Taxes; q: Quarter }) {
  const queries = useQueryClient();
  const [filedDate, setFiledDate] = useState("");
  const change = useMutation({
    mutationFn: (filed: boolean) =>
      api(`/api/payroll/taxes/${filed ? "filed" : "unfiled"}`, "POST", { year: data.year, quarter: q.quarter, filedDate }),
    onSuccess: () => queries.invalidateQueries({ queryKey: ["payroll"] }),
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <div className="space-y-3">
      {!q.hasTax && (
        <p className="text-sm text-muted-foreground">
          Nothing this quarter is subject to withholding, Social Security or Medicare. The IRS requires a first Form 941 only once
          something is; after that, one every quarter.
        </p>
      )}
      {q.filedDate && <p className="text-sm">Marked as filed on {usDate(q.filedDate)}. These are the figures as of then.</p>}
      {!q.filedDate && (
        <p className="text-sm text-muted-foreground">
          Due {usDate(q.due)}, or {usDate(q.extended)} if every deposit was on time. The church signs and files it.
        </p>
      )}
      <div className={`${CARD} overflow-x-auto !p-0`}>
        <table className="w-full text-sm">
          <thead><tr className={HEAD}><th className="p-3">Line</th><th className="p-3"></th><th className="p-3 text-right">Column 1</th><th className="p-3 text-right">Amount</th></tr></thead>
          <tbody>
            {rows941(q.lines).map(([line, label, wages, amount]) => (
              <tr key={line} className="border-b border-border last:border-0">
                <td className="p-3">{line}</td>
                <td className="p-3">{label}</td>
                <td className="p-3 text-right tabular-nums">{wages}</td>
                <td className="p-3 text-right tabular-nums">{amount}</td>
              </tr>
            ))}
            <tr className="border-t border-border">
              <td className="p-3">16</td>
              <td className="p-3" colSpan={3}>
                {q.lines.line12 < 2500
                  ? "Under $2,500: check the first box."
                  : `Monthly depositor. Month 1 ${money(q.lines.months[0]!)}, month 2 ${money(q.lines.months[1]!)}, month 3 ${money(q.lines.months[2]!)}.`}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      {!data.employer.ein && <p className="text-sm text-destructive">No EIN on file. Add it on the 1099s page before filing.</p>}
      <div className="flex flex-wrap items-end gap-3">
        <Button onClick={() => form941Worksheet(data.employer, data.year, q.quarter, q.lines, q.due).save(`941-worksheet-${data.year}-Q${q.quarter}.pdf`)}>
          Download worksheet
        </Button>
        {q.filedDate ? (
          <Button variant="outline" disabled={change.isPending}
            onClick={() => confirm("Unmark this quarter? Do this only if the form wasn't actually filed.") && change.mutate(false)}>
            Unmark as filed
          </Button>
        ) : (
          <>
            <label className="text-sm">Date filed<Input type="date" value={filedDate} onChange={(e) => setFiledDate(e.target.value)} /></label>
            <Button variant="outline" disabled={!filedDate || change.isPending}
              onClick={() => confirm("Mark as filed? Its paychecks will be locked.") && change.mutate(true)}>
              Mark as filed
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

export function Return941Tab() {
  const [year, setYear] = useState(defaultYear);
  const [quarter, setQuarter] = useState(1);
  const { data, error } = useTaxes(year);
  const q = data?.quarters[quarter - 1];
  return (
    <div className="space-y-3">
      <div className="flex gap-3">
        <YearPicker year={year} setYear={setYear} />
        <label className="block text-sm">
          <span className="mb-1 block font-medium">Quarter</span>
          <select className={`${SELECT} !w-56`} value={quarter} onChange={(e) => setQuarter(Number(e.target.value))}>
            {["January to March", "April to June", "July to September", "October to December"].map((label, i) => (
              <option key={label} value={i + 1}>{label}</option>
            ))}
          </select>
        </label>
      </div>
      {error && <p className="text-sm text-destructive">{(error as Error).message}</p>}
      {data && q && (
        <>
          <Notices data={data} />
          <QuarterCard key={`${year}-${quarter}`} data={data} q={q} />
          <OutsidePayCard key={year} data={data} />
        </>
      )}
    </div>
  );
}
