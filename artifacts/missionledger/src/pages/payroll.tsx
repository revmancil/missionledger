/** Payroll: paydays, paychecks, tax deposits, Form 941, staff and setup. The server does all the math. */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AppLayout } from "@/components/layout/AppLayout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api, ApiError, money, usDate, CARD, HEAD, SELECT } from "@/lib/payrollApi";
import { PayrollReminders } from "@/components/PayrollReminders";
import { DepositsTab, Return941Tab } from "@/pages/payroll-taxes";
import { checksPdf, type CheckLayout, type PrintableCheck } from "@/lib/checkPdf";
import { payStubsPdf, type PayStub, type StubAmounts } from "@/lib/payStubPdf";
import { useEntitlements } from "@/hooks/use-entitlements";

interface Account { id: string; code: string; name: string; type: "EXPENSE" | "LIABILITY" }
interface Setup {
  settings: Record<string, any>;
  accounts: Account[];
  banks: { id: string; name: string }[];
  funds: { id: string; name: string }[];
  taxYears: number[];
  canStoreNumbers: boolean;
}
type Person = Record<string, any> & { id: string; firstName: string; lastName: string; active: boolean };
interface Preview {
  checks: { employeeId: string; name: string; method: "CHECK" | "OTHER"; alreadyPaid: boolean; amounts: StubAmounts }[];
  net: number;
}
interface Paycheck extends PayStub {
  id: string;
  runId: string;
  bankStatus: string | null;
  void: boolean;
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block text-sm">
      <span className="mb-1 block font-medium">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}

// ── Setup ───────────────────────────────────────────────────────────────────

const ACCOUNT_FIELDS = [
  ["wagesAccountId", "Wages", "EXPENSE", ""],
  ["employerTaxAccountId", "Employer payroll taxes", "EXPENSE", "The church's share of Social Security and Medicare."],
  ["taxesPayableAccountId", "Payroll taxes payable", "LIABILITY", "Holds what is owed to the IRS until you pay it."],
  ["housingAccountId", "Housing allowance", "EXPENSE", "Left blank, it goes with wages."],
  ["reimbursementAccountId", "Reimbursements", "EXPENSE", "Needed only if you reimburse through payroll."],
  ["deductionsAccountId", "Deductions payable", "LIABILITY", "Needed only for 403(b), health or other deductions."],
] as const;

function SetupTab({ setup }: { setup: Setup }) {
  const queries = useQueryClient();
  const [form, setForm] = useState<Record<string, any>>(setup.settings);
  const save = useMutation({
    mutationFn: () => api("/api/payroll/settings", "PUT", form),
    onSuccess: () => { toast.success("Saved."); queries.invalidateQueries({ queryKey: ["payroll"] }); },
    onError: (e: Error) => toast.error(e.message),
  });
  const set = (key: string, value: unknown) => setForm((f) => ({ ...f, [key]: value }));
  return (
    <div className={`${CARD} max-w-3xl space-y-4`}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Pay from bank account" hint="To print checks, also set up this account on the Checks page.">
          <select className={SELECT} value={form.bankAccountId ?? ""} onChange={(e) => set("bankAccountId", e.target.value)}>
            <option value="">Choose</option>
            {setup.banks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </Field>
        <Field label="Fund">
          <select className={SELECT} value={form.fundId ?? ""} onChange={(e) => set("fundId", e.target.value)}>
            <option value="">No fund</option>
            {setup.funds.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
        </Field>
        {ACCOUNT_FIELDS.map(([key, label, type, hint]) => (
          <Field key={key} label={label} hint={hint}>
            <select className={SELECT} value={form[key] ?? ""} onChange={(e) => set(key, e.target.value)}>
              <option value="">Choose</option>
              {setup.accounts.filter((a) => a.type === type).map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
            </select>
          </Field>
        ))}
      </div>
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-1" checked={form.elected8274 === true} onChange={(e) => set("elected8274", e.target.checked)} />
        <span>
          The church filed Form 8274 to opt out of employer Social Security and Medicare. No one has them withheld; staff pay
          them on their own tax returns. Check this only if the form was filed.
        </span>
      </label>
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-1" checked={form.semiweekly === true} onChange={(e) => set("semiweekly", e.target.checked)} />
        <span>
          The church deposits payroll taxes twice a week. This applies only if it reported more than $50,000 on its Forms 941
          in the IRS lookback period (for 2027, July 2025 through June 2026). Most churches deposit monthly.
        </span>
      </label>
      <Button disabled={save.isPending} onClick={() => save.mutate()}>Save setup</Button>
    </div>
  );
}

// ── Staff ───────────────────────────────────────────────────────────────────

const NEW_PERSON = {
  firstName: "", lastName: "", address: "", workerType: "STAFF", payType: "SALARY", payRate: "", payFrequency: "BIWEEKLY",
  housingAllowance: "", w4Version: "NEW", filingStatus: "SINGLE", multipleJobs: false, dependentsCredit: "", otherIncome: "",
  deductions: "", extraWithholding: "", allowances: 0, exempt: false, withholdIncomeTax: false, retirement: "", health: "",
  otherDeduction: "", expenseAccountId: "", paymentMethod: "CHECK", bankType: "CHECKING", ssn: "", bankRouting: "",
  bankAccount: "", priorYear: "", priorSocialSecurityWages: "", priorMedicareWages: "", active: true,
};

function PersonDialog({ person, setup, onClose }: { person: Person | null; setup: Setup; onClose: () => void }) {
  const queries = useQueryClient();
  const [form, setForm] = useState<Record<string, any>>(() => {
    const start: Record<string, any> = { ...NEW_PERSON, ...(person ?? {}), ssn: "", bankRouting: "", bankAccount: "" };
    // Zero amounts show as empty boxes.
    for (const key of Object.keys(start)) if (start[key] === 0 && key !== "allowances") start[key] = "";
    return start;
  });
  const set = (key: string, value: unknown) => setForm((f) => ({ ...f, [key]: value }));
  const save = useMutation({
    mutationFn: () => api(person ? `/api/payroll/employees/${person.id}` : "/api/payroll/employees", person ? "PUT" : "POST", form),
    onSuccess: () => { queries.invalidateQueries({ queryKey: ["payroll"] }); onClose(); },
    onError: (e: Error) => toast.error(e.message),
  });
  const minister = form.workerType === "MINISTER";
  const input = (key: string, label: string, props: React.ComponentProps<typeof Input> = {}, hint?: string) => (
    <Field label={label} hint={hint}>
      <Input {...props} value={form[key] ?? ""} onChange={(e) => set(key, e.target.value)} />
    </Field>
  );
  const amount = (key: string, label: string, hint?: string) => input(key, label, { type: "number", min: 0, step: "0.01" }, hint);
  const select = (key: string, label: string, options: [string, string][], hint?: string) => (
    <Field label={label} hint={hint}>
      <select className={SELECT} value={form[key]} onChange={(e) => set(key, e.target.value)}>
        {options.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
      </select>
    </Field>
  );
  const tick = (key: string, label: string) => (
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={form[key] === true} onChange={(e) => set(key, e.target.checked)} /> {label}
    </label>
  );
  const section = (title: string, children: React.ReactNode) => (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold">{title}</h3>
      <div className="grid gap-3 sm:grid-cols-2">{children}</div>
    </div>
  );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader><DialogTitle>{person ? `${person.firstName} ${person.lastName}` : "Add a person"}</DialogTitle></DialogHeader>
        <div className="space-y-5">
          {section("Person", <>
            {input("firstName", "First name")}
            {input("lastName", "Last name")}
            {input("address", "Address")}
            {input("ssn", "Social Security number", { autoComplete: "off", disabled: !setup.canStoreNumbers },
              person?.ssnOnFile ? `On file: ${person.ssnOnFile}. Leave blank to keep it.` : "Needed for the year-end W-2.")}
            {select("workerType", "Kind of worker", [["STAFF", "Staff"], ["MINISTER", "Minister (clergy)"]])}
          </>)}
          {section("Pay", <>
            {select("payType", "Paid by", [["SALARY", "Salary"], ["HOURLY", "The hour"]])}
            {amount("payRate", form.payType === "HOURLY" ? "Rate per hour" : "Salary each pay period",
              minister ? "Not counting the housing allowance." : undefined)}
            {select("payFrequency", "How often", [["WEEKLY", "Weekly"], ["BIWEEKLY", "Every two weeks"], ["SEMIMONTHLY", "Twice a month"], ["MONTHLY", "Monthly"]])}
            {minister && amount("housingAllowance", "Housing allowance each pay period", "As designated in advance by the church board.")}
            {select("paymentMethod", "Paid with", [["CHECK", "Printed check"], ["OTHER", "Handwritten check, transfer or other"]])}
            <Field label="Expense account" hint="Left as is, pay goes to the wages account.">
              <select className={SELECT} value={form.expenseAccountId} onChange={(e) => set("expenseAccountId", e.target.value)}>
                <option value="">Wages account</option>
                {setup.accounts.filter((a) => a.type === "EXPENSE").map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
              </select>
            </Field>
          </>)}
          {section("Federal withholding (from Form W-4)", <>
            {select("w4Version", "W-4 on file", [["NEW", "2020 or later"], ["OLD", "2019 or earlier"], ["NONE", "None yet"]],
              form.w4Version === "NONE" ? "Withheld as single with no adjustments until they give you one." : undefined)}
            {form.w4Version !== "NONE" && select("filingStatus", "Filing status", [["SINGLE", "Single or married filing separately"], ["MARRIED", "Married filing jointly"], ["HOH", "Head of household"]])}
            {form.w4Version === "OLD" && input("allowances", "Allowances", { type: "number", min: 0 })}
            {form.w4Version === "NEW" && <>
              {amount("dependentsCredit", "Step 3: dependents (yearly)")}
              {amount("otherIncome", "Step 4(a): other income (yearly)")}
              {amount("deductions", "Step 4(b): deductions (yearly)")}
              <div className="self-end">{tick("multipleJobs", "Step 2 box is checked")}</div>
            </>}
            {form.w4Version !== "NONE" && amount("extraWithholding", "Extra to withhold each pay")}
            <div className="space-y-2 self-end">
              {tick("exempt", "Claims exemption from withholding")}
              {minister && tick("withholdIncomeTax", "Calculate income tax from the W-4")}
            </div>
            {minister && (
              <p className="text-xs text-muted-foreground sm:col-span-2">
                Ministers have no Social Security or Medicare withheld. Income tax withholding is voluntary: tick the box, or
                enter only an extra amount to withhold a flat sum.
              </p>
            )}
          </>)}
          {section("Deductions each pay period", <>
            {amount("retirement", "403(b) before tax")}
            {amount("health", "Health premium before tax (Section 125)")}
            {amount("otherDeduction", "Other, after tax")}
          </>)}
          {section("Bank account (for direct deposit later)", <>
            {input("bankRouting", "Routing number", { autoComplete: "off", disabled: !setup.canStoreNumbers },
              person?.routingOnFile ? `On file: ${person.routingOnFile}. Leave blank to keep it.` : undefined)}
            {input("bankAccount", "Account number", { autoComplete: "off", disabled: !setup.canStoreNumbers },
              person?.accountOnFile ? `On file: ${person.accountOnFile}. Leave blank to keep it.` : undefined)}
            {select("bankType", "Account type", [["CHECKING", "Checking"], ["SAVINGS", "Savings"]])}
          </>)}
          <details className="text-sm">
            <summary className="cursor-pointer text-muted-foreground">Paid earlier this year outside MissionLedger</summary>
            <div className="mt-2 grid gap-3 sm:grid-cols-3">
              {input("priorYear", "Year", { type: "number" })}
              {amount("priorSocialSecurityWages", "Social Security wages")}
              {amount("priorMedicareWages", "Medicare wages")}
            </div>
          </details>
          {person && tick("active", "Still on payroll")}
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={onClose}>Cancel</Button>
            <Button disabled={save.isPending} onClick={() => save.mutate()}>Save</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function StaffTab({ people, setup }: { people: Person[]; setup: Setup }) {
  const [editing, setEditing] = useState<Person | "new" | null>(null);
  return (
    <div className="space-y-3">
      <Button onClick={() => setEditing("new")}>Add a person</Button>
      <div className={`${CARD} overflow-x-auto !p-0`}>
        <table className="w-full text-sm">
          <thead><tr className={HEAD}><th className="p-3">Name</th><th className="p-3">Kind</th><th className="p-3 text-right">Pay</th><th className="p-3">Paid with</th><th className="p-3"></th></tr></thead>
          <tbody>
            {people.map((p) => (
              <tr key={p.id} className={`border-b border-border last:border-0 ${p.active ? "" : "text-muted-foreground"}`}>
                <td className="p-3">{p.firstName} {p.lastName}{p.active ? "" : " (not on payroll)"}</td>
                <td className="p-3">{p.workerType === "MINISTER" ? "Minister" : "Staff"}</td>
                <td className="p-3 text-right tabular-nums">{money(p.payRate)}{p.payType === "HOURLY" ? " an hour" : ""}</td>
                <td className="p-3">{p.paymentMethod === "CHECK" ? "Printed check" : "Other"}</td>
                <td className="p-3 text-right"><Button size="sm" variant="outline" onClick={() => setEditing(p)}>Edit</Button></td>
              </tr>
            ))}
            {!people.length && <tr><td colSpan={5} className="p-4 text-muted-foreground">No one is on payroll yet.</td></tr>}
          </tbody>
        </table>
      </div>
      {editing && <PersonDialog person={editing === "new" ? null : editing} setup={setup} onClose={() => setEditing(null)} />}
    </div>
  );
}

// ── Payday ──────────────────────────────────────────────────────────────────

/** Downloads the printed checks just written, using the account's saved alignment. */
async function printChecks(checkIds: string[], bankAccountId: string) {
  const [all, accounts] = await Promise.all([
    api<(PrintableCheck & { id: string })[]>("/api/checks"),
    api<(CheckLayout & { id: string })[]>("/api/checks/setup"),
  ]);
  const account = accounts.find((a) => a.id === bankAccountId);
  const mine = all.filter((c) => checkIds.includes(c.id)).sort((a, b) => Number(a.checkNumber) - Number(b.checkNumber));
  if (account && mine.length) checksPdf(mine, account).save("paychecks.pdf");
}

function PaydayTab({ people, setup }: { people: Person[]; setup: Setup }) {
  const queries = useQueryClient();
  const [frequency, setFrequency] = useState("BIWEEKLY");
  const [dates, setDates] = useState({ periodStart: "", periodEnd: "", payDate: "" });
  const [entries, setEntries] = useState<Record<string, Record<string, any>>>({});
  const [preview, setPreview] = useState<Preview | null>(null);
  const due = people.filter((p) => p.active && p.payFrequency === frequency);
  const chosen = due.filter((p) => entries[p.id]?.skip !== true);
  const body = () => ({
    ...dates,
    entries: chosen.map((p) => ({ employeeId: p.id, ...entries[p.id] })),
  });
  const change = (id: string, key: string, value: unknown) => {
    setPreview(null);
    setEntries((all) => ({ ...all, [id]: { ...all[id], [key]: value } }));
  };

  const calculate = useMutation({
    mutationFn: () => api<Preview>("/api/payroll/preview", "POST", body()),
    onSuccess: setPreview,
    onError: (e: Error) => toast.error(e.message),
  });
  const record = useMutation({
    mutationFn: async () => {
      const send = (confirmRepeat: boolean) =>
        api<{ count: number; checkIds: string[]; bankAccountId: string; warnings: string[] }>(
          "/api/payroll/runs", "POST", { ...body(), expectedNet: preview!.net, confirmRepeat });
      try {
        return await send(false);
      } catch (e) {
        if (e instanceof ApiError && e.code === "ALREADY_PAID" && confirm(e.message)) return send(true);
        throw e;
      }
    },
    onSuccess: async (done) => {
      setPreview(null);
      setEntries({});
      // Register, reports and balances change too.
      queries.invalidateQueries();
      toast.success(`Recorded ${done.count} paycheck(s). Pay stubs are under Paychecks.`, { duration: 8000 });
      done.warnings.forEach((w) => toast.warning(w, { duration: 10000 }));
      if (done.checkIds.length) {
        await printChecks(done.checkIds, done.bankAccountId).catch(() => toast.error("Print the checks from the Checks page."));
      }
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const small = (p: Person, key: string, label: string) => (
    <Input aria-label={`${label} for ${p.firstName} ${p.lastName}`} type="number" min={0} step="0.01" className="h-8 w-24"
      value={entries[p.id]?.[key] ?? ""} onChange={(e) => change(p.id, key, e.target.value)} />
  );
  const column = (key: keyof StubAmounts) => preview!.checks.reduce((s, c) => s + c.amounts[key], 0);
  const columns: [keyof StubAmounts, string][] = [
    ["gross", "Gross pay"], ["housing", "Housing"], ["reimbursement", "Reimbursed"], ["federalTax", "Income tax"],
    ["socialSecurity", "Social Sec."], ["medicare", "Medicare"], ["retirement", "403(b)"], ["health", "Health"],
    ["otherDeduction", "Other"], ["net", "Net pay"],
  ];
  const shown = preview ? columns.filter(([key]) => key === "gross" || key === "net" || column(key)) : [];

  return (
    <div className="space-y-3">
      <div className={`${CARD} grid gap-3 sm:grid-cols-4`}>
        <Field label="Who is paid">
          <select className={SELECT} value={frequency} onChange={(e) => { setFrequency(e.target.value); setPreview(null); }}>
            <option value="WEEKLY">Weekly staff</option><option value="BIWEEKLY">Every-two-weeks staff</option>
            <option value="SEMIMONTHLY">Twice-a-month staff</option><option value="MONTHLY">Monthly staff</option>
          </select>
        </Field>
        {([["periodStart", "Period starts"], ["periodEnd", "Period ends"], ["payDate", "Pay date"]] as const).map(([key, label]) => (
          <Field key={key} label={label}>
            <Input type="date" value={dates[key]} onChange={(e) => { setDates((d) => ({ ...d, [key]: e.target.value })); setPreview(null); }} />
          </Field>
        ))}
        <p className="text-xs text-muted-foreground sm:col-span-4">
          Tax figures are loaded for {setup.taxYears.join(", ")}. The pay date decides the tax year.
        </p>
      </div>

      <div className={`${CARD} overflow-x-auto !p-0`}>
        <table className="w-full text-sm">
          <thead><tr className={HEAD}><th className="p-3">Pay</th><th className="p-3">Hours</th><th className="p-3">Overtime hours</th><th className="p-3">Extra pay</th><th className="p-3">Reimbursement</th></tr></thead>
          <tbody>
            {due.map((p) => (
              <tr key={p.id} className="border-b border-border last:border-0">
                <td className="p-3">
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={entries[p.id]?.skip !== true} onChange={(e) => change(p.id, "skip", !e.target.checked)} />
                    {p.firstName} {p.lastName}
                  </label>
                </td>
                <td className="p-3">{p.payType === "HOURLY" ? small(p, "hours", "Hours") : "—"}</td>
                <td className="p-3">{p.payType === "HOURLY" ? small(p, "overtimeHours", "Overtime hours") : "—"}</td>
                <td className="p-3">{small(p, "extraPay", "Extra pay")}</td>
                <td className="p-3">{small(p, "reimbursement", "Reimbursement")}</td>
              </tr>
            ))}
            {!due.length && <tr><td colSpan={5} className="p-4 text-muted-foreground">No one on payroll is paid this often.</td></tr>}
          </tbody>
        </table>
      </div>
      <Button disabled={!chosen.length || calculate.isPending} onClick={() => calculate.mutate()}>Calculate</Button>

      {preview && (
        <div className="space-y-3">
          <div className={`${CARD} overflow-x-auto !p-0`}>
            <table className="w-full text-sm">
              <thead><tr className={HEAD}><th className="p-3">Name</th>{shown.map(([key, label]) => <th key={key} className="p-3 text-right">{label}</th>)}</tr></thead>
              <tbody>
                {preview.checks.map((c) => (
                  <tr key={c.employeeId} className="border-b border-border">
                    <td className="p-3">{c.name}{c.alreadyPaid && <span className="ml-2 text-xs text-destructive">already paid for this period</span>}</td>
                    {shown.map(([key]) => <td key={key} className="p-3 text-right tabular-nums">{money(c.amounts[key])}</td>)}
                  </tr>
                ))}
                <tr className="font-semibold"><td className="p-3">Total</td>{shown.map(([key]) => <td key={key} className="p-3 text-right tabular-nums">{money(column(key))}</td>)}</tr>
              </tbody>
            </table>
          </div>
          <p className="text-sm text-muted-foreground">
            Employer's share of Social Security and Medicare: {money(column("employerSocialSecurity") + column("employerMedicare"))}.
            Federal taxes to deposit for this payday: {money(column("federalTax") + column("socialSecurity") + column("medicare") + column("employerSocialSecurity") + column("employerMedicare"))}.
          </p>
          {preview.checks.some((c) => c.method === "OTHER") && (
            <p className="text-sm text-muted-foreground">
              For anyone not paid by printed check, pay them yourself. The bank import recognizes a transfer for the same
              amount around the pay date, so it isn't added twice.
            </p>
          )}
          <Button disabled={record.isPending} onClick={() => record.mutate()}>
            {record.isPending ? "Recording…" : "Record payroll and print checks"}
          </Button>
        </div>
      )}
    </div>
  );
}

// ── Paychecks ───────────────────────────────────────────────────────────────

function PaychecksTab() {
  const queries = useQueryClient();
  const [year, setYear] = useState(() => Math.max(new Date().getFullYear(), 2027));
  const { data, error } = useQuery({
    queryKey: ["payroll", "paychecks", year],
    queryFn: () => api<{ companyName: string; paychecks: Paycheck[] }>(`/api/payroll/paychecks?year=${year}`),
  });
  const cancel = useMutation({
    mutationFn: (paycheckIds: string[]) => api("/api/payroll/void", "POST", { paycheckIds }),
    onSuccess: () => { toast.success("Voided."); queries.invalidateQueries(); },
    onError: (e: Error) => toast.error(e.message),
  });
  const stubs = (rows: Paycheck[], name: string) => payStubsPdf(data!.companyName, rows).save(name);
  const all = data?.paychecks ?? [];
  const runs = [...new Set(all.map((p) => p.runId))].map((id) => all.filter((p) => p.runId === id));

  return (
    <div className="space-y-3">
      <Field label="Year">
        <select className={`${SELECT} !w-32`} value={year} onChange={(e) => setYear(Number(e.target.value))}>
          {[2029, 2028, 2027, 2026].map((y) => <option key={y} value={y}>{y}</option>)}
        </select>
      </Field>
      {error && <p className="text-sm text-destructive">{(error as Error).message}</p>}
      {data && !runs.length && <p className="text-muted-foreground">No paychecks dated in {year}.</p>}
      {runs.map((run) => {
        const live = run.filter((p) => !p.void);
        return (
          <div key={run[0]!.runId} className={`${CARD} overflow-x-auto !p-0`}>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border p-3">
              <p className="font-semibold">Pay date {usDate(run[0]!.payDate)}</p>
              {!!live.length && (
                <div className="flex gap-2">
                  <Button size="sm" variant="outline" onClick={() => stubs(live, `pay-stubs-${run[0]!.payDate}.pdf`)}>All pay stubs</Button>
                  <Button size="sm" variant="outline" disabled={cancel.isPending}
                    onClick={() => confirm(`Void all ${live.length} paychecks dated ${usDate(run[0]!.payDate)}?`) && cancel.mutate(live.map((p) => p.id))}>
                    Void payday
                  </Button>
                </div>
              )}
            </div>
            <table className="w-full text-sm">
              <tbody>
                {run.map((p) => (
                  <tr key={p.id} className={`border-b border-border last:border-0 ${p.void ? "text-muted-foreground line-through" : ""}`}>
                    <td className="p-3">{p.employeeName}</td>
                    <td className="p-3">{p.checkNumber ? `Check ${p.checkNumber}` : "Other"}</td>
                    <td className="p-3 text-right tabular-nums">{money(p.amounts.net)}</td>
                    <td className="p-3 text-right whitespace-nowrap">
                      {p.void ? "Void" : (
                        <>
                          <Button size="sm" variant="ghost" onClick={() => stubs([p], `pay-stub-${p.payDate}.pdf`)}>Pay stub</Button>
                          <Button size="sm" variant="ghost" disabled={cancel.isPending}
                            onClick={() => confirm(`Void the ${money(p.amounts.net)} paycheck to ${p.employeeName}?`) && cancel.mutate([p.id])}>
                            Void
                          </Button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })}
    </div>
  );
}

export default function PayrollPage() {
  const { financeAccess, enterprise } = useEntitlements();
  const allowed = financeAccess && enterprise;
  const setup = useQuery({ queryKey: ["payroll", "setup"], enabled: allowed, queryFn: () => api<Setup>("/api/payroll/setup") });
  const people = useQuery({ queryKey: ["payroll", "staff"], enabled: allowed, queryFn: () => api<Person[]>("/api/payroll/employees") });

  return (
    <AppLayout title="Payroll">
      <div className="max-w-6xl space-y-4">
        {!allowed && <p className="text-muted-foreground">Payroll needs the Enterprise plan and finance access.</p>}
        {(setup.error || people.error) && <p className="text-sm text-destructive">{((setup.error ?? people.error) as Error).message}</p>}
        {setup.data && people.data && (
          <Tabs defaultValue="payday">
            <div className="mb-3"><PayrollReminders link={false} /></div>
            <TabsList>
              <TabsTrigger value="payday">Payday</TabsTrigger>
              <TabsTrigger value="paychecks">Paychecks</TabsTrigger>
              <TabsTrigger value="deposits">Tax deposits</TabsTrigger>
              <TabsTrigger value="f941">Form 941</TabsTrigger>
              <TabsTrigger value="staff">Staff</TabsTrigger>
              <TabsTrigger value="setup">Setup</TabsTrigger>
            </TabsList>
            <TabsContent value="payday"><PaydayTab people={people.data} setup={setup.data} /></TabsContent>
            <TabsContent value="paychecks"><PaychecksTab /></TabsContent>
            <TabsContent value="deposits"><DepositsTab /></TabsContent>
            <TabsContent value="f941"><Return941Tab /></TabsContent>
            <TabsContent value="staff"><StaffTab people={people.data} setup={setup.data} /></TabsContent>
            <TabsContent value="setup"><SetupTab setup={setup.data} /></TabsContent>
          </Tabs>
        )}
      </div>
    </AppLayout>
  );
}
