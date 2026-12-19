import { useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { CheckCircle2, FileSpreadsheet, XCircle } from "lucide-react";
import { toast } from "sonner";
import { authJsonFetch, readJsonSafe } from "@/lib/auth-fetch";
import { cn } from "@/lib/utils";
import { StepCard, Warnings, call, plural, readAsBase64, selectClass } from "./shared";

interface Account { id: string; code: string; name: string; type: string }
interface TypeRow { type: string; label: string; direction: "IN" | "OUT"; count: number; total: number }
interface CategoryRow { name: string; count: number; total: number }
interface PayeeRow { group: string; name: string; type: string; direction: "IN" | "OUT"; count: number; total: number }
interface Month { month: string; lines: number; in: number; out: number; balance: number }
interface Preview {
  summary: { lines: number; from: string; to: string; opening: number; closing: number; months: Month[] };
  types: TypeRow[];
  categories: CategoryRow[];
  payees: PayeeRow[];
  quickBooks: { matched: number; checks: number } | null;
  newVendors: number;
  accounts: Account[];
  suggested: { types: Record<string, string>; categories: Record<string, string>; openingAccountId: string | null };
  blockers: string[];
  warnings: string[];
}
interface BankAccount { id: string; name: string; lastFour: string | null }
interface MemoRule { contains: string; accountId: string }

const usd = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
const day = (ymd: string) => `${ymd.slice(5, 7)}/${ymd.slice(8, 10)}/${ymd.slice(0, 4)}`;
const GROUPS: Array<[string, string]> = [["ASSET", "Assets"], ["LIABILITY", "Liabilities"], ["EQUITY", "Net assets"], ["INCOME", "Income"], ["EXPENSE", "Expenses"]];

function AccountSelect({ accounts, value, onChange, empty, label }: {
  accounts: Account[]; value: string; onChange: (id: string) => void; empty: string; label: string;
}) {
  return (
    <select className={cn(selectClass, "w-full max-w-[18rem]")} aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{empty}</option>
      {GROUPS.map(([type, title]) => (
        <optgroup key={type} label={title}>
          {accounts.filter((a) => a.type === type).map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}
        </optgroup>
      ))}
    </select>
  );
}

function Files({ files, onPick, label, disabled }: { files: File[]; onPick: (f: File[]) => void; label: string; disabled?: boolean }) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <input
        ref={ref}
        type="file"
        multiple
        accept=".csv,.xlsx"
        aria-label={label}
        className="hidden"
        onChange={(e) => { onPick(Array.from(e.target.files ?? [])); e.target.value = ""; }}
      />
      <Button type="button" variant="outline" disabled={disabled} onClick={() => ref.current?.click()}>
        <FileSpreadsheet className="mr-2 h-4 w-4" /> {label}
      </Button>
      {files.length > 0 && <span className="text-sm text-muted-foreground">{files.map((f) => f.name).join(", ")}</span>}
    </div>
  );
}

const encode = (files: File[]) => Promise.all(files.map(async (f) => ({ fileName: f.name, fileBase64: await readAsBase64(f) })));

export function HistoryStep({ onDone }: { onDone: () => void }) {
  const { data: banks } = useQuery<BankAccount[]>({
    queryKey: ["qbo-import-banks"],
    queryFn: async () => {
      const res = await authJsonFetch("/api/bank-accounts");
      return (await readJsonSafe<BankAccount[]>(res)) ?? [];
    },
  });
  const [bankAccountId, setBankAccountId] = useState("");
  const [statements, setStatements] = useState<File[]>([]);
  const [vendorFiles, setVendorFiles] = useState<File[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [types, setTypes] = useState<Record<string, string>>({});
  const [categories, setCategories] = useState<Record<string, string>>({});
  const [payees, setPayees] = useState<Record<string, string>>({});
  const [rules, setRules] = useState<MemoRule[]>([]);
  const [openingAccountId, setOpeningAccountId] = useState("");
  const [createVendors, setCreateVendors] = useState(true);
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState(25);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  const clear = () => { setPreview(null); setResult(null); };
  const body = async () => ({ bankAccountId, statements: await encode(statements), vendorFiles: await encode(vendorFiles) });

  async function check() {
    setBusy(true);
    clear();
    try {
      const data = await call<Preview>("/history/preview", "POST", await body());
      setPreview(data);
      setTypes(data.suggested.types);
      setCategories(data.suggested.categories);
      setOpeningAccountId(data.suggested.openingAccountId ?? "");
      setPayees({});
      setRules([]);
      setSearch("");
      setShown(25);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function commit() {
    setBusy(true);
    try {
      const out = await call<{ transactions: number; vendorsCreated: number; closing: number; months: number; bankName: string }>(
        "/history/commit", "POST",
        { ...(await body()), choices: { types, categories, payees, memoRules: rules }, openingAccountId, createVendors },
      );
      setResult(
        `Added ${plural(out.transactions, "transaction")} to ${out.bankName}${out.vendorsCreated ? ` and ${plural(out.vendorsCreated, "vendor")}` : ""}. ` +
        `All ${out.months} month-end balances agree with the bank; the register now ends at ${usd(out.closing)}.`,
      );
      setPreview(null);
      setStatements([]);
      setVendorFiles([]);
      onDone();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  const years = useMemo(() => {
    const map = new Map<string, { year: string; lines: number; in: number; out: number; balance: number }>();
    for (const m of preview?.summary.months ?? []) {
      const year = m.month.slice(0, 4);
      const y = map.get(year) ?? { year, lines: 0, in: 0, out: 0, balance: 0 };
      y.lines += m.lines; y.in += m.in; y.out += m.out; y.balance = m.balance;
      map.set(year, y);
    }
    return [...map.values()];
  }, [preview]);

  const found = (preview?.payees ?? []).filter((p) => p.name.toLowerCase().includes(search.trim().toLowerCase()));
  const unset = (preview?.types ?? []).filter((t) => !types[t.type]).length;
  const needsOpening = !!preview && preview.summary.opening !== 0 && !openingAccountId;
  const ready = !!preview && preview.blockers.length === 0 && unset === 0 && !needsOpening;
  const bankName = banks?.find((b) => b.id === bankAccountId)?.name ?? "the bank account";

  return (
    <StepCard n={3} title="Transaction history">
      <p className="mb-3 text-sm text-muted-foreground">
        Your past transactions come from the <b>bank's own history downloads</b>, so every month can be checked against the
        bank balance. Download one account's history as CSV or Excel, as many years as you need. A QuickBooks{" "}
        <b>Transaction List by Vendor</b> is optional: it adds who each check was to and what it was for.
      </p>

      <div className="space-y-3">
        <label className="flex flex-wrap items-center gap-2 text-sm">
          Bank account
          <select
            className={selectClass}
            value={bankAccountId}
            onChange={(e) => { setBankAccountId(e.target.value); clear(); }}
          >
            <option value="">Choose…</option>
            {(banks ?? []).map((b) => <option key={b.id} value={b.id}>{b.name}{b.lastFour ? ` (…${b.lastFour})` : ""}</option>)}
          </select>
        </label>
        <Files label="Choose bank statement files" files={statements} disabled={busy} onPick={(f) => { setStatements(f); clear(); }} />
        <Files label="Add QuickBooks vendor report (optional)" files={vendorFiles} disabled={busy} onPick={(f) => { setVendorFiles(f); clear(); }} />
        <Button onClick={check} disabled={busy || !bankAccountId || statements.length === 0}>
          {busy && !preview ? "Reading the files…" : "Check these files"}
        </Button>
      </div>

      {result && (
        <p className="mt-3 flex items-start gap-2 text-sm text-emerald-700"><CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /> {result}</p>
      )}

      {preview && (
        <div className="mt-5 space-y-6">
          <div>
            <p className="text-sm">
              <b>{plural(preview.summary.lines, "transaction")}</b> from {day(preview.summary.from)} to {day(preview.summary.to)}.
              The bank balance starts at <b>{usd(preview.summary.opening)}</b> and ends at <b>{usd(preview.summary.closing)}</b>.
              {preview.quickBooks && <> QuickBooks identified <b>{preview.quickBooks.matched.toLocaleString()}</b> of its {preview.quickBooks.checks.toLocaleString()} checks on these statements.</>}
            </p>
            <div className="mt-2 overflow-auto rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Year</TableHead><TableHead className="text-right">Lines</TableHead>
                    <TableHead className="text-right">Money in</TableHead><TableHead className="text-right">Money out</TableHead>
                    <TableHead className="text-right">Ending balance</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {years.map((y) => (
                    <TableRow key={y.year}>
                      <TableCell>{y.year}</TableCell>
                      <TableCell className="text-right tabular-nums">{y.lines.toLocaleString()}</TableCell>
                      <TableCell className="text-right tabular-nums">{usd(y.in)}</TableCell>
                      <TableCell className="text-right tabular-nums">{usd(y.out)}</TableCell>
                      <TableCell className="text-right tabular-nums">{usd(y.balance)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </div>

          {preview.blockers.length > 0 && (
            <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-900" role="alert">
              <div className="mb-1 flex items-center gap-2 font-medium"><XCircle className="h-4 w-4" /> Sort these out before importing</div>
              <ul className="list-disc space-y-0.5 pl-5">{preview.blockers.map((b, i) => <li key={i}>{b}</li>)}</ul>
            </div>
          )}
          <Warnings items={preview.warnings} />

          <div>
            <h3 className="mb-1 font-semibold">Where should each kind of transaction go?</h3>
            <p className="mb-2 text-sm text-muted-foreground">
              These apply wherever nothing more specific below does. You can re-file any single transaction in the register later.
            </p>
            <ul className="divide-y rounded-lg border">
              {preview.types.map((t) => (
                <li key={t.type} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                  <div>
                    <div className="font-medium">{t.label}</div>
                    <div className="text-xs text-muted-foreground">{t.count.toLocaleString()} · {usd(t.total)} {t.direction === "IN" ? "in" : "out"}</div>
                  </div>
                  <AccountSelect
                    accounts={preview.accounts} label={`Account for ${t.label}`} empty="Choose…"
                    value={types[t.type] ?? ""} onChange={(id) => setTypes((s) => ({ ...s, [t.type]: id }))}
                  />
                </li>
              ))}
              {preview.summary.opening !== 0 && (
                <li className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                  <div>
                    <div className="font-medium">Starting balance</div>
                    <div className="text-xs text-muted-foreground">{usd(preview.summary.opening)} already in the bank on {day(preview.summary.from)}</div>
                  </div>
                  <AccountSelect
                    accounts={preview.accounts} label="Account for the starting balance" empty="Choose…"
                    value={openingAccountId} onChange={setOpeningAccountId}
                  />
                </li>
              )}
            </ul>
          </div>

          {preview.categories.length > 0 && (
            <div>
              <h3 className="mb-1 font-semibold">Checks QuickBooks has a category for</h3>
              <ul className="max-h-80 divide-y overflow-auto rounded-lg border">
                {preview.categories.map((c) => (
                  <li key={c.name} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                    <div>
                      <div className="font-medium">{c.name}</div>
                      <div className="text-xs text-muted-foreground">{plural(c.count, "check")} · {usd(c.total)}</div>
                    </div>
                    <AccountSelect
                      accounts={preview.accounts} label={`Account for QuickBooks category ${c.name}`} empty="Use the choice for checks"
                      value={categories[c.name] ?? ""} onChange={(id) => setCategories((s) => ({ ...s, [c.name]: id }))}
                    />
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div>
            <h3 className="mb-1 font-semibold">Particular payees (optional)</h3>
            <p className="mb-2 text-sm text-muted-foreground">Largest first. A choice here wins over everything above and below.</p>
            <Input className="mb-2 h-9 max-w-xs" placeholder="Search payees" aria-label="Search payees" value={search} onChange={(e) => { setSearch(e.target.value); setShown(25); }} />
            <ul className="max-h-96 divide-y overflow-auto rounded-lg border">
              {found.slice(0, shown).map((p) => (
                <li key={p.group} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                  <div className="min-w-0">
                    <div className="break-words font-medium">{p.name}</div>
                    <div className="text-xs text-muted-foreground">{p.count.toLocaleString()} · {usd(p.total)} {p.direction === "IN" ? "in" : "out"}</div>
                  </div>
                  <AccountSelect
                    accounts={preview.accounts} label={`Account for ${p.name}`} empty="No special choice"
                    value={payees[p.group] ?? ""} onChange={(id) => setPayees((s) => ({ ...s, [p.group]: id }))}
                  />
                </li>
              ))}
              {found.length === 0 && <li className="px-3 py-2 text-sm text-muted-foreground">No payee matches that.</li>}
            </ul>
            {found.length > shown && (
              <Button variant="link" size="sm" className="px-0" onClick={() => setShown((n) => n + 50)}>
                Show more ({(found.length - shown).toLocaleString()} left)
              </Button>
            )}
          </div>

          <div>
            <h3 className="mb-1 font-semibold">By wording (optional)</h3>
            <p className="mb-2 text-sm text-muted-foreground">
              For example, file anything whose memo says "health insurance" to the insurance account.
            </p>
            <div className="space-y-2">
              {rules.map((r, i) => (
                <div key={i} className="flex flex-wrap items-center gap-2">
                  <Input
                    className="h-9 w-56" placeholder="Memo contains…" aria-label={`Wording ${i + 1}`} value={r.contains}
                    onChange={(e) => setRules((s) => s.map((x, j) => (j === i ? { ...x, contains: e.target.value } : x)))}
                  />
                  <AccountSelect
                    accounts={preview.accounts} label={`Account for wording ${i + 1}`} empty="Choose…" value={r.accountId}
                    onChange={(id) => setRules((s) => s.map((x, j) => (j === i ? { ...x, accountId: id } : x)))}
                  />
                  <Button variant="ghost" size="sm" onClick={() => setRules((s) => s.filter((_, j) => j !== i))}>Remove</Button>
                </div>
              ))}
              <Button variant="outline" size="sm" onClick={() => setRules((s) => [...s, { contains: "", accountId: "" }])}>Add a wording rule</Button>
            </div>
          </div>

          {preview.newVendors > 0 && (
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={createVendors} onCheckedChange={(v) => setCreateVendors(!!v)} />
              Also add the {plural(preview.newVendors, "vendor")} named on these payments, so 1099 totals include them
            </label>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={() => setConfirming(true)} disabled={busy || !ready}>
              Import {plural(preview.summary.lines, "transaction")}
            </Button>
            <Button variant="outline" onClick={clear} disabled={busy}>Cancel</Button>
            {!ready && preview.blockers.length === 0 && (
              <span className="text-sm text-muted-foreground">
                Choose an account for {unset > 0 ? plural(unset, "more kind of transaction", "more kinds of transaction") : "the starting balance"}.
              </span>
            )}
          </div>
        </div>
      )}

      <AlertDialog open={confirming} onOpenChange={(open) => !open && !busy && setConfirming(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Add this history to {bankName}?</AlertDialogTitle>
            <AlertDialogDescription>
              {preview && <>{plural(preview.summary.lines, "transaction")} from {day(preview.summary.from)} to {day(preview.summary.to)} will be
              added to the register and the books, marked as reconciled. You can undo it from Past imports.</>}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Not yet</AlertDialogCancel>
            <AlertDialogAction onClick={(e) => { e.preventDefault(); void commit(); }} disabled={busy}>
              {busy ? "Importing… this can take a minute" : "Import history"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </StepCard>
  );
}
