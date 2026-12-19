import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getGetVendorsQueryKey } from "@workspace/api-client-react";
import { AppLayout } from "@/components/layout/AppLayout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { AlertTriangle, CheckCircle2, FileSpreadsheet, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { CHART_OF_ACCOUNTS_QUERY_KEY } from "@/hooks/use-chart-of-accounts";
import { cn, formatDate } from "@/lib/utils";
import { RequestError, StepCard, Warnings, call, plural, readAsBase64, selectClass } from "@/components/qbo-import/shared";
import { HistoryStep } from "@/components/qbo-import/history-step";

type CoaType = "ASSET" | "LIABILITY" | "EQUITY" | "INCOME" | "EXPENSE";
type Action = "MATCH" | "CREATE" | "SKIP";

interface AccountRow {
  key: string;
  fullName: string;
  name: string;
  number: string | null;
  qboType: string;
  type: CoaType | null;
  action: Action;
  matchId: string | null;
  code: string | null;
  note: string | null;
}
interface ExistingAccount { id: string; code: string; name: string; type: CoaType }
interface AccountPreview { rows: AccountRow[]; warnings: string[]; existing: ExistingAccount[] }
interface Choice { action: Action; matchId: string | null; code: string }

interface VendorRow {
  key: string;
  name: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  action: "CREATE" | "EXISTS";
  existingName: string | null;
}
interface VendorPreview { rows: VendorRow[]; warnings: string[] }

interface Batch {
  id: string;
  kind: string;
  fileName: string | null;
  summary: Record<string, any>;
  createdBy: string | null;
  createdAt: string;
  undoneAt: string | null;
}

const TYPE_LABEL: Record<CoaType, string> = {
  ASSET: "Asset", LIABILITY: "Liability", EQUITY: "Net assets / equity", INCOME: "Income", EXPENSE: "Expense",
};
function FilePicker({ file, onPick, disabled }: { file: File | null; onPick: (f: File | null) => void; disabled?: boolean }) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <input
        ref={ref}
        type="file"
        accept=".xlsx,.csv"
        className="hidden"
        onChange={(e) => { onPick(e.target.files?.[0] ?? null); e.target.value = ""; }}
      />
      <Button type="button" variant="outline" disabled={disabled} onClick={() => ref.current?.click()}>
        <FileSpreadsheet className="mr-2 h-4 w-4" />
        {file ? "Choose a different file" : "Choose the Excel file"}
      </Button>
      {file && <span className="text-sm text-muted-foreground">{file.name}</span>}
    </div>
  );
}

// ─── Step 1: chart of accounts ───────────────────────────────────────────────────────────

function AccountsStep({ onDone }: { onDone: () => void }) {
  const queryClient = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<AccountPreview | null>(null);
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  const reset = () => { setPreview(null); setChoices({}); setResult(null); };

  async function pick(f: File | null) {
    setFile(f);
    reset();
    if (!f) return;
    setBusy(true);
    try {
      const data = await call<AccountPreview>("/accounts/preview", "POST", { fileBase64: await readAsBase64(f), fileName: f.name });
      setPreview(data);
      setChoices(Object.fromEntries(data.rows.map((r) => [r.key, { action: r.action, matchId: r.matchId, code: r.code ?? "" }])));
    } catch (err) {
      toast.error((err as Error).message);
      setFile(null);
    } finally {
      setBusy(false);
    }
  }

  const setChoice = (key: string, patch: Partial<Choice>) =>
    setChoices((c) => ({ ...c, [key]: { ...c[key], ...patch } }));

  const rows = preview?.rows ?? [];
  const counts = {
    create: rows.filter((r) => choices[r.key]?.action === "CREATE").length,
    match: rows.filter((r) => choices[r.key]?.action === "MATCH").length,
    skip: rows.filter((r) => choices[r.key]?.action === "SKIP").length,
  };

  // Problems the person can fix before sending: a missing account to match, or a number used twice.
  const codeUse = new Map<string, number>();
  const existingCodes = new Set((preview?.existing ?? []).map((a) => a.code));
  for (const r of rows) {
    const c = choices[r.key];
    if (c?.action === "CREATE" && c.code.trim()) codeUse.set(c.code.trim(), (codeUse.get(c.code.trim()) ?? 0) + 1);
  }
  const problem = (r: AccountRow): string | null => {
    const c = choices[r.key];
    if (!c) return null;
    if (c.action === "MATCH" && !c.matchId) return "Choose an account";
    if (c.action === "CREATE") {
      const code = c.code.trim();
      if (!code) return "Enter an account number";
      if (existingCodes.has(code)) return "Number already used";
      if ((codeUse.get(code) ?? 0) > 1) return "Number used twice here";
    }
    return null;
  };
  const hasProblem = rows.some((r) => problem(r));

  async function commit() {
    if (!file || !preview) return;
    setBusy(true);
    try {
      const out = await call<{ created: number; matched: number; skipped: number }>("/accounts/commit", "POST", {
        fileBase64: await readAsBase64(file),
        fileName: file.name,
        choices,
      });
      setResult(`Added ${plural(out.created, "account")}, matched ${out.matched} to accounts you already had${out.skipped ? `, skipped ${out.skipped}` : ""}.`);
      setPreview(null);
      setFile(null);
      void queryClient.invalidateQueries({ queryKey: CHART_OF_ACCOUNTS_QUERY_KEY });
      onDone();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <StepCard n={1} title="Chart of accounts">
      <p className="mb-3 text-sm text-muted-foreground">
        In QuickBooks Online, go to <b>Reports</b>, open <b>Account List</b>, and use <b>Export to Excel</b>. Include inactive
        accounts if you want old history to land in the right place.
      </p>
      <FilePicker file={file} onPick={pick} disabled={busy} />
      {busy && !preview && <p className="mt-3 text-sm text-muted-foreground">Reading the file…</p>}
      {result && (
        <p className="mt-3 flex items-center gap-2 text-sm text-emerald-700"><CheckCircle2 className="h-4 w-4" /> {result}</p>
      )}

      {preview && (
        <div className="mt-4">
          <Warnings items={preview.warnings} />
          <p className="mb-2 mt-4 text-sm">
            <b>{plural(counts.create, "account")}</b> will be added, <b>{counts.match}</b> matched to accounts you already have
            {counts.skip > 0 && <>, <b>{counts.skip}</b> skipped</>}. Nothing changes until you press Import.
          </p>
          <div className="max-h-[28rem] overflow-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>In QuickBooks</TableHead>
                  <TableHead>What to do</TableHead>
                  <TableHead>Details</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => {
                  const c = choices[r.key];
                  const issue = problem(r);
                  const options = (preview.existing ?? []).filter((a) => a.type === r.type);
                  return (
                    <TableRow key={r.key}>
                      <TableCell className="align-top">
                        <div className="font-medium">{r.fullName}</div>
                        <div className="text-xs text-muted-foreground">
                          {r.number ? `${r.number} · ` : ""}{r.qboType}{r.type ? ` → ${TYPE_LABEL[r.type]}` : ""}
                        </div>
                      </TableCell>
                      <TableCell className="align-top">
                        {!r.type ? (
                          <span className="text-sm text-muted-foreground">Skipped</span>
                        ) : (
                          <div className="flex flex-wrap items-center gap-2">
                            <select
                              className={selectClass}
                              aria-label={`What to do with ${r.fullName}`}
                              value={c?.action ?? "SKIP"}
                              onChange={(e) => setChoice(r.key, { action: e.target.value as Action })}
                            >
                              <option value="CREATE">Add as a new account</option>
                              <option value="MATCH">Use an account I already have</option>
                              <option value="SKIP">Skip</option>
                            </select>
                            {c?.action === "CREATE" && (
                              <Input
                                className="h-9 w-28"
                                aria-label={`Account number for ${r.fullName}`}
                                value={c.code}
                                onChange={(e) => setChoice(r.key, { code: e.target.value })}
                              />
                            )}
                            {c?.action === "MATCH" && (
                              <select
                                className={cn(selectClass, "max-w-[18rem]")}
                                aria-label={`Account to use for ${r.fullName}`}
                                value={c.matchId ?? ""}
                                onChange={(e) => setChoice(r.key, { matchId: e.target.value || null })}
                              >
                                <option value="">Choose…</option>
                                {options.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}
                              </select>
                            )}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="align-top text-xs text-muted-foreground">
                        {issue ? <span className="font-medium text-red-600">{issue}</span> : r.note}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
          <div className="mt-4 flex gap-2">
            <Button onClick={commit} disabled={busy || hasProblem}>
              {busy ? "Importing…" : `Import ${plural(counts.create, "new account")}`}
            </Button>
            <Button variant="outline" onClick={() => { setFile(null); reset(); }} disabled={busy}>Cancel</Button>
          </div>
        </div>
      )}
    </StepCard>
  );
}

// ─── Step 2: vendors ─────────────────────────────────────────────────────────────────────

function VendorsStep({ onDone }: { onDone: () => void }) {
  const queryClient = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<VendorPreview | null>(null);
  const [left, setLeft] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  async function pick(f: File | null) {
    setFile(f);
    setPreview(null);
    setLeft(new Set());
    setResult(null);
    if (!f) return;
    setBusy(true);
    try {
      setPreview(await call<VendorPreview>("/vendors/preview", "POST", { fileBase64: await readAsBase64(f), fileName: f.name }));
    } catch (err) {
      toast.error((err as Error).message);
      setFile(null);
    } finally {
      setBusy(false);
    }
  }

  const rows = preview?.rows ?? [];
  const toAdd = rows.filter((r) => r.action === "CREATE" && !left.has(r.key));
  const already = rows.filter((r) => r.action === "EXISTS").length;

  async function commit() {
    if (!file) return;
    setBusy(true);
    try {
      const out = await call<{ created: number; alreadyHere: number }>("/vendors/commit", "POST", {
        fileBase64: await readAsBase64(file),
        fileName: file.name,
        exclude: [...left],
      });
      setResult(`Added ${plural(out.created, "vendor")}. ${out.alreadyHere} were already in MissionLedger.`);
      setPreview(null);
      setFile(null);
      void queryClient.invalidateQueries({ queryKey: getGetVendorsQueryKey() });
      onDone();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <StepCard n={2} title="Vendors">
      <p className="mb-3 text-sm text-muted-foreground">
        In QuickBooks Online, open <b>Reports</b>, choose <b>Vendor Contact List</b>, and use <b>Export to Excel</b>. QuickBooks
        doesn't export tax IDs, so you'll collect a W-9 from each vendor who needs a 1099.
      </p>
      <FilePicker file={file} onPick={pick} disabled={busy} />
      {busy && !preview && <p className="mt-3 text-sm text-muted-foreground">Reading the file…</p>}
      {result && (
        <p className="mt-3 flex items-center gap-2 text-sm text-emerald-700"><CheckCircle2 className="h-4 w-4" /> {result}</p>
      )}
      {preview && (
        <div className="mt-4">
          <Warnings items={preview.warnings} />
          <p className="mb-2 mt-4 text-sm">
            <b>{plural(toAdd.length, "vendor")}</b> will be added. <b>{already}</b> already in MissionLedger will be left as they are.
          </p>
          <div className="max-h-[24rem] overflow-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10">Add</TableHead>
                  <TableHead>Vendor</TableHead>
                  <TableHead>Contact</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => (
                  <TableRow key={r.key} className={cn(r.action === "EXISTS" && "text-muted-foreground")}>
                    <TableCell>
                      {r.action === "CREATE" ? (
                        <Checkbox
                          aria-label={`Add ${r.name}`}
                          checked={!left.has(r.key)}
                          onCheckedChange={(on) => setLeft((s) => { const n = new Set(s); if (on) n.delete(r.key); else n.add(r.key); return n; })}
                        />
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <div className="font-medium">{r.name}</div>
                      {r.action === "EXISTS" && <div className="text-xs">Already here as “{r.existingName}”</div>}
                    </TableCell>
                    <TableCell className="text-xs">{[r.email, r.phone, r.address].filter(Boolean).join(" · ")}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <div className="mt-4 flex gap-2">
            <Button onClick={commit} disabled={busy || toAdd.length === 0}>
              {busy ? "Importing…" : `Import ${plural(toAdd.length, "vendor")}`}
            </Button>
            <Button variant="outline" onClick={() => { setFile(null); setPreview(null); }} disabled={busy}>Cancel</Button>
          </div>
        </div>
      )}
    </StepCard>
  );
}

// ─── History and undo ────────────────────────────────────────────────────────────────────

const KIND_LABEL: Record<string, string> = { ACCOUNTS: "Chart of accounts", VENDORS: "Vendors", HISTORY: "Transaction history" };

function describe(b: Batch): string {
  const s = b.summary ?? {};
  if (b.undoneAt) {
    const kept = s.keptBecauseInUse ?? 0;
    return `Undone: removed ${s.removed ?? 0}${kept ? `, kept ${kept} that are now in use` : ""}`;
  }
  if (b.kind === "ACCOUNTS") return `Added ${s.created ?? 0}, matched ${s.matched ?? 0}${s.skipped ? `, skipped ${s.skipped}` : ""}`;
  if (b.kind === "HISTORY") return `${Number(s.transactions ?? 0).toLocaleString()} transactions, ${formatDate(`${s.from}T12:00:00`)} to ${formatDate(`${s.to}T12:00:00`)}`;
  if (b.kind === "VENDORS") return `Added ${s.created ?? 0}${s.alreadyHere ? `, ${s.alreadyHere} already here` : ""}`;
  return "";
}

function History({ refreshKey }: { refreshKey: number }) {
  const queryClient = useQueryClient();
  const { data } = useQuery<Batch[]>({
    queryKey: ["qbo-import-batches", refreshKey],
    queryFn: () => call<Batch[]>("/batches", "GET"),
  });
  const [undoing, setUndoing] = useState<Batch | null>(null);
  const [busy, setBusy] = useState(false);

  async function undo() {
    if (!undoing) return;
    setBusy(true);
    try {
      const out = await call<{ removed: number; keptBecauseInUse: number }>(`/batches/${undoing.id}/undo`, "POST");
      toast.success(
        out.keptBecauseInUse
          ? `Removed ${out.removed}. Kept ${out.keptBecauseInUse} that something else now uses.`
          : `Removed ${out.removed}.`,
      );
      void queryClient.invalidateQueries({ queryKey: ["qbo-import-batches"] });
      void queryClient.invalidateQueries({ queryKey: CHART_OF_ACCOUNTS_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: getGetVendorsQueryKey() });
      setUndoing(null);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!data || data.length === 0) return null;
  return (
    <section className="rounded-xl border bg-card p-5 shadow-sm">
      <h2 className="mb-3 text-lg font-semibold">Past imports</h2>
      <ul className="divide-y">
        {data.map((b) => (
          <li key={b.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
            <div>
              <div className="font-medium">{KIND_LABEL[b.kind] ?? b.kind}{b.fileName ? ` · ${b.fileName}` : ""}</div>
              <div className="text-xs text-muted-foreground">
                {formatDate(b.createdAt)}{b.createdBy ? ` by ${b.createdBy}` : ""} · {describe(b)}
              </div>
            </div>
            {!b.undoneAt && (b.kind === "ACCOUNTS" || b.kind === "VENDORS" || b.kind === "HISTORY") && (
              <Button variant="outline" size="sm" onClick={() => setUndoing(b)}>
                <Undo2 className="mr-2 h-4 w-4" /> Undo
              </Button>
            )}
          </li>
        ))}
      </ul>

      <AlertDialog open={!!undoing} onOpenChange={(open) => !open && !busy && setUndoing(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Undo this import?</AlertDialogTitle>
            <AlertDialogDescription>
              {undoing?.kind === "HISTORY" ? (
                <>This removes every transaction this import added to {String(undoing.summary?.bankName ?? "the bank account")},
                including any you have edited since. It can't be done once a later period has been reconciled.</>
              ) : (
                <>This removes the {undoing?.kind === "VENDORS" ? "vendors" : "accounts"} this import added. Anything you've
                since used in a transaction, journal entry or 1099 record stays. Accounts and vendors that were already
                here are not touched.</>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Keep it</AlertDialogCancel>
            <AlertDialogAction onClick={(e) => { e.preventDefault(); void undo(); }} disabled={busy}>
              {busy ? "Undoing…" : "Undo import"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

// ─── Page ────────────────────────────────────────────────────────────────────────────────

export default function QboImportPage() {
  const [refreshKey, setRefreshKey] = useState(0);
  const refresh = () => setRefreshKey((k) => k + 1);
  return (
    <AppLayout title="Import from QuickBooks">
      <div className="mx-auto max-w-4xl space-y-6">
        <p className="text-sm text-muted-foreground">
          Bring your QuickBooks Online lists into MissionLedger one step at a time. You'll see exactly what will happen before
          anything is added, and each import can be undone.
        </p>
        <AccountsStep onDone={refresh} />
        <VendorsStep onDone={refresh} />
        <HistoryStep onDone={refresh} />
        <History refreshKey={refreshKey} />
      </div>
    </AppLayout>
  );
}
