import { Fragment, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useGetBills, useGetFunds, useGetVendors } from "@workspace/api-client-react";
import { Plus, Printer, Settings2, FileText, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { AppLayout } from "@/components/layout/AppLayout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useChartOfAccounts } from "@/hooks/use-chart-of-accounts";
import { useEntitlements } from "@/hooks/use-entitlements";
import { authJsonFetch, readJsonSafe } from "@/lib/auth-fetch";
import {
  alignmentPdf, checksPdf, CHECK_FIELDS,
  type CheckFieldKey, type CheckLayout, type CheckPosition, type PrintableCheck,
} from "@/lib/checkPdf";
import { formatCurrency, formatDate, cn } from "@/lib/utils";

interface Account {
  id: string;
  name: string;
  lastFour: string | null;
  nextNumber: number | null;
  suggestedNumber: number | null;
  position: CheckPosition;
  offsetX: number;
  offsetY: number;
  fields: NonNullable<CheckLayout["fields"]>;
  showAddress: boolean;
}

interface Check extends PrintableCheck {
  id: string;
  status: "ISSUED" | "VOID";
  bankAccountId: string;
  bankStatus: string | null;
}

interface Written {
  checks: Check[];
  warnings: string[];
}

class ApiError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

async function api<T>(url: string, method = "GET", body?: unknown): Promise<T> {
  const res = await authJsonFetch(url, {
    method,
    ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  const data = await readJsonSafe<any>(res);
  if (!res.ok) throw new ApiError(data?.message || data?.error || "Something went wrong", data?.code);
  return data as T;
}

const SELECT = "flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm";
const today = () => new Date().toLocaleDateString("en-CA");

/** Downloads the PDF. Reprinting reuses the account's saved alignment. */
function print(checks: Check[], account: Account | undefined) {
  if (!account || checks.length === 0) return;
  const numbers = checks.map((c) => c.checkNumber);
  const name = numbers.length === 1 ? `check-${numbers[0]}` : `checks-${numbers[0]}-${numbers[numbers.length - 1]}`;
  checksPdf(checks, account).save(`${name}.pdf`);
  toast.success("Open the PDF and print it at Actual size (100%), not Fit to page.", { duration: 10000 });
}

function SetupDialog({ account, onClose }: { account: Account; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [nextNumber, setNextNumber] = useState(String(account.nextNumber ?? account.suggestedNumber ?? ""));
  const [position, setPosition] = useState<CheckPosition>(account.position);
  const [offsetX, setOffsetX] = useState(String(account.offsetX));
  const [offsetY, setOffsetY] = useState(String(account.offsetY));
  const [showAddress, setShowAddress] = useState(account.showAddress);
  const [moved, setMoved] = useState(() =>
    Object.fromEntries(
      CHECK_FIELDS.map((f) => [f.key, { x: String(account.fields[f.key]?.x ?? 0), y: String(account.fields[f.key]?.y ?? 0) }]),
    ) as Record<CheckFieldKey, { x: string; y: string }>,
  );
  const [saving, setSaving] = useState(false);
  const layout: CheckLayout = {
    position,
    offsetX: Number(offsetX) || 0,
    offsetY: Number(offsetY) || 0,
    fields: Object.fromEntries(
      CHECK_FIELDS.map((f) => [f.key, { x: Number(moved[f.key].x) || 0, y: Number(moved[f.key].y) || 0 }]),
    ),
    showAddress,
  };
  const move = (key: CheckFieldKey, axis: "x" | "y", value: string) =>
    setMoved((all) => ({ ...all, [key]: { ...all[key], [axis]: value } }));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api(`/api/checks/setup/${account.id}`, "PUT", { nextNumber: Number(nextNumber), ...layout });
      await queryClient.invalidateQueries({ queryKey: ["checks"] });
      toast.success("Check settings saved");
      onClose();
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-[480px] max-h-[90vh] overflow-y-auto">
        <DialogHeader><DialogTitle>Check setup: {account.name}</DialogTitle></DialogHeader>
        <form onSubmit={save} className="space-y-4 pt-4">
          <label className="block space-y-1">
            <span className="text-sm font-medium">Number on the next blank check</span>
            <Input type="number" min="1" step="1" required value={nextNumber} onChange={(e) => setNextNumber(e.target.value)} />
          </label>
          <label className="block space-y-1">
            <span className="text-sm font-medium">Where the check sits on the page</span>
            <select className={SELECT} value={position} onChange={(e) => setPosition(e.target.value as CheckPosition)}>
              <option value="TOP">Top, with two stubs below</option>
              <option value="MIDDLE">Middle, with a stub above and below</option>
              <option value="BOTTOM">Bottom, with two stubs above</option>
            </select>
          </label>
          <div className="grid grid-cols-2 gap-4">
            <label className="block space-y-1">
              <span className="text-sm font-medium">Nudge right (inches)</span>
              <Input type="number" min="-1" max="1" step="0.01" value={offsetX} onChange={(e) => setOffsetX(e.target.value)} />
            </label>
            <label className="block space-y-1">
              <span className="text-sm font-medium">Nudge down (inches)</span>
              <Input type="number" min="-1" max="1" step="0.01" value={offsetY} onChange={(e) => setOffsetY(e.target.value)} />
            </label>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" className="h-4 w-4" checked={showAddress} onChange={(e) => setShowAddress(e.target.checked)} />
            Print the payee's address (for window envelopes)
          </label>
          <details className="rounded-lg border border-border p-3" open={Object.keys(account.fields).length > 0}>
            <summary className="cursor-pointer text-sm font-medium">Move one field</summary>
            <p className="mt-2 text-xs text-muted-foreground">
              For stock where one item sits in a different spot. Inches, added to the nudge above.
            </p>
            <div className="mt-3 grid grid-cols-[1fr_5.5rem_5.5rem] items-center gap-2 text-sm">
              <span />
              <span className="text-xs text-muted-foreground">Right</span>
              <span className="text-xs text-muted-foreground">Down</span>
              {CHECK_FIELDS.filter((f) => showAddress || f.key !== "address").map((f) => (
                <Fragment key={f.key}>
                  <span>{f.label}</span>
                  {(["x", "y"] as const).map((axis) => (
                    <Input
                      key={axis}
                      type="number"
                      min="-3"
                      max="3"
                      step="0.01"
                      aria-label={`Move ${f.label} ${axis === "x" ? "right" : "down"}`}
                      value={moved[f.key][axis]}
                      onChange={(e) => move(f.key, axis, e.target.value)}
                    />
                  ))}
                </Fragment>
              ))}
            </div>
          </details>
          <p className="text-xs text-muted-foreground">
            Print the test page on plain paper and hold it against a blank check before using real stock. Negative numbers
            move left or up.
          </p>
          <div className="flex flex-wrap justify-between gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => alignmentPdf(layout).save("check-alignment-test.pdf")}>
              <Printer className="w-4 h-4 mr-2" /> Test page
            </Button>
            <Button type="submit" disabled={saving}>{saving ? "Saving..." : "Save"}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const blankLine = () => ({ key: crypto.randomUUID(), chartAccountId: "", fundId: "", amount: "" });

function WriteDialog({ account, onClose }: { account: Account; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { data: vendors = [] } = useGetVendors();
  const { data: funds = [] } = useGetFunds();
  const { data: coa = [] } = useChartOfAccounts();
  const [date, setDate] = useState(today());
  const [vendorId, setVendorId] = useState("");
  const [payee, setPayee] = useState("");
  const [memo, setMemo] = useState("");
  const [lines, setLines] = useState([blankLine()]);
  const [saving, setSaving] = useState(false);

  const accounts = (coa as any[]).filter((a) => ["EXPENSE", "ASSET", "LIABILITY"].includes(a.type) && a.isActive !== false);
  const total = lines.reduce((s, l) => s + Math.round((Number(l.amount) || 0) * 100), 0) / 100;
  const change = (key: string, patch: Partial<ReturnType<typeof blankLine>>) =>
    setLines((all) => all.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    const body = {
      bankAccountId: account.id,
      date,
      vendorId: vendorId || null,
      payee,
      memo,
      lines: lines.map((l) => ({ chartAccountId: l.chartAccountId, fundId: l.fundId || null, amount: Number(l.amount) })),
    };
    try {
      let result: Written;
      try {
        result = await api<Written>("/api/checks", "POST", body);
      } catch (err) {
        if (!(err instanceof ApiError) || err.code !== "POSSIBLE_DUPLICATE" || !confirm(err.message)) throw err;
        result = await api<Written>("/api/checks", "POST", { ...body, confirmDuplicate: true });
      }
      print(result.checks, account);
      result.warnings.forEach((w) => toast.warning(w, { duration: 15000 }));
      await queryClient.invalidateQueries();
      onClose();
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-[640px] max-h-[90vh] overflow-y-auto">
        <DialogHeader><DialogTitle>Write check {account.nextNumber}</DialogTitle></DialogHeader>
        <form onSubmit={submit} className="space-y-4 pt-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="block space-y-1">
              <span className="text-sm font-medium">Vendor</span>
              <select
                className={SELECT}
                value={vendorId}
                onChange={(e) => {
                  setVendorId(e.target.value);
                  setPayee((vendors as any[]).find((v) => v.id === e.target.value)?.name ?? "");
                }}
              >
                <option value="">-- Not a vendor --</option>
                {(vendors as any[]).map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
              </select>
            </label>
            <label className="block space-y-1">
              <span className="text-sm font-medium">Date</span>
              <Input type="date" required value={date} onChange={(e) => setDate(e.target.value)} />
            </label>
          </div>
          <label className="block space-y-1">
            <span className="text-sm font-medium">Pay to the order of</span>
            <Input required maxLength={80} value={payee} onChange={(e) => setPayee(e.target.value)} />
          </label>
          <label className="block space-y-1">
            <span className="text-sm font-medium">Memo</span>
            <Input maxLength={60} value={memo} onChange={(e) => setMemo(e.target.value)} />
          </label>

          <div className="space-y-2">
            <span className="text-sm font-medium">What it's for</span>
            {lines.map((l, i) => (
              <div key={l.key} className="grid grid-cols-1 sm:grid-cols-[1fr_9rem_7rem_2.5rem] gap-2">
                <select
                  className={SELECT}
                  required
                  aria-label={`Account, line ${i + 1}`}
                  value={l.chartAccountId}
                  onChange={(e) => change(l.key, { chartAccountId: e.target.value })}
                >
                  <option value="">-- Account --</option>
                  {accounts.map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name}</option>)}
                </select>
                <select
                  className={SELECT}
                  aria-label={`Fund, line ${i + 1}`}
                  value={l.fundId}
                  onChange={(e) => change(l.key, { fundId: e.target.value })}
                >
                  <option value="">No fund</option>
                  {(funds as any[]).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                </select>
                <Input
                  type="number"
                  step="0.01"
                  min="0.01"
                  required
                  placeholder="Amount"
                  aria-label={`Amount, line ${i + 1}`}
                  value={l.amount}
                  onChange={(e) => change(l.key, { amount: e.target.value })}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  disabled={lines.length === 1}
                  aria-label={`Remove line ${i + 1}`}
                  onClick={() => setLines((all) => all.filter((x) => x.key !== l.key))}
                >
                  <Trash2 className="w-4 h-4" />
                </Button>
              </div>
            ))}
            <Button type="button" variant="outline" size="sm" onClick={() => setLines((all) => [...all, blankLine()])}>
              <Plus className="w-4 h-4 mr-1" /> Add line
            </Button>
          </div>

          <div className="flex items-center justify-between pt-2">
            <span className="text-sm font-semibold tabular-nums">Total {formatCurrency(total)}</span>
            <Button type="submit" disabled={saving}>{saving ? "Saving..." : "Save and print"}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const remaining = (bill: any) => Math.max(0, Math.round((bill.amount - (bill.paidAmount || 0)) * 100)) / 100;

function PayBillsDialog({ account, onClose }: { account: Account; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { data: bills = [], isLoading } = useGetBills();
  const [date, setDate] = useState(today());
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  const open = (bills as any[]).filter((b) => b.status !== "VOID" && remaining(b) > 0);
  const picked = open.filter((b) => chosen[b.id] !== undefined);
  const count = new Set(picked.map((b) => b.vendorId)).size;
  const total = picked.reduce((s, b) => s + Math.round((Number(chosen[b.id]) || 0) * 100), 0) / 100;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const result = await api<Written>("/api/checks/pay-bills", "POST", {
        bankAccountId: account.id,
        date,
        items: picked.map((b) => ({ billId: b.id, amount: Number(chosen[b.id]) })),
      });
      print(result.checks, account);
      result.warnings.forEach((w) => toast.warning(w, { duration: 15000 }));
      await queryClient.invalidateQueries();
      onClose();
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-[640px] max-h-[90vh] overflow-y-auto">
        <DialogHeader><DialogTitle>Pay bills by check</DialogTitle></DialogHeader>
        <form onSubmit={submit} className="space-y-4 pt-4">
          <label className="block space-y-1 max-w-[12rem]">
            <span className="text-sm font-medium">Check date</span>
            <Input type="date" required value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          {isLoading ? (
            <p className="text-sm text-muted-foreground">Loading bills...</p>
          ) : open.length === 0 ? (
            <p className="text-sm text-muted-foreground">No unpaid bills. Record bills on the Bills page first.</p>
          ) : (
            <ul className="divide-y divide-border rounded-lg border border-border">
              {open.map((b) => {
                const blocked = !b.vendorId ? "Add a vendor to this bill first" : !b.accountId ? "Add an expense account first" : "";
                const on = chosen[b.id] !== undefined;
                return (
                  <li key={b.id} className="flex flex-wrap items-center gap-3 p-3 text-sm">
                    <input
                      type="checkbox"
                      className="h-4 w-4"
                      aria-label={`Pay ${b.description}`}
                      disabled={Boolean(blocked)}
                      checked={on}
                      onChange={(e) =>
                        setChosen((c) => {
                          const next = { ...c };
                          if (e.target.checked) next[b.id] = remaining(b).toFixed(2);
                          else delete next[b.id];
                          return next;
                        })
                      }
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium break-words">{b.description}</span>
                      <span className="block text-xs text-muted-foreground">
                        {blocked || `${b.vendor?.name} · due ${formatDate(b.dueDate)} · ${formatCurrency(remaining(b))} owed`}
                      </span>
                    </span>
                    {on && (
                      <Input
                        type="number"
                        step="0.01"
                        min="0.01"
                        max={remaining(b)}
                        required
                        className="w-32"
                        aria-label={`Amount for ${b.description}`}
                        value={chosen[b.id]}
                        onChange={(e) => setChosen((c) => ({ ...c, [b.id]: e.target.value }))}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <div className="flex items-center justify-between pt-2">
            <span className="text-sm font-semibold tabular-nums">
              {count} {count === 1 ? "check" : "checks"}, {formatCurrency(total)}
            </span>
            <Button type="submit" disabled={saving || picked.length === 0}>{saving ? "Saving..." : "Save and print"}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export default function ChecksPage() {
  const queryClient = useQueryClient();
  const { financeAccess, enterprise } = useEntitlements();
  const allowed = financeAccess && enterprise;
  const setup = useQuery<Account[]>({ queryKey: ["checks", "setup"], enabled: allowed, queryFn: () => api("/api/checks/setup") });
  const list = useQuery<Check[]>({ queryKey: ["checks", "list"], enabled: allowed, queryFn: () => api("/api/checks") });
  const [accountId, setAccountId] = useState("");
  const [dialog, setDialog] = useState<"setup" | "write" | "bills" | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const accounts = setup.data ?? [];
  const account = accounts.find((a) => a.id === accountId) ?? accounts.find((a) => a.nextNumber) ?? accounts[0];
  const checks = list.data ?? [];

  const act = async (check: Check, action: "void" | "reissue") => {
    const what = `check ${check.checkNumber} to ${check.payee} for ${formatCurrency(check.amount)}`;
    const next = accounts.find((a) => a.id === check.bankAccountId)?.nextNumber;
    const question = action === "void"
      ? `Void ${what}? Any bill it paid will be open again, and the number won't be used again.`
      : `Void ${what} and write the same payment on check ${next}? Use this when the check was spoiled.`;
    if (!confirm(question)) return;
    setBusy(check.id);
    try {
      const result = await api<Partial<Written>>(`/api/checks/${check.id}/${action}`, "POST", {});
      if (result.checks) print(result.checks, accounts.find((a) => a.id === check.bankAccountId));
      else toast.success(`Check ${check.checkNumber} voided`);
      await queryClient.invalidateQueries();
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setBusy(null);
    }
  };

  const reprint = (check: Check) => {
    if (!confirm(`Print check ${check.checkNumber} again? Only do this if it didn't print on check stock the first time, so there is never a second copy of the same check.`)) return;
    print([check], accounts.find((a) => a.id === check.bankAccountId));
  };

  if (!allowed) {
    return (
      <AppLayout title="Checks">
        <p className="text-sm text-muted-foreground">Check writing is part of the Enterprise plan and requires finance access.</p>
      </AppLayout>
    );
  }

  return (
    <AppLayout title="Checks">
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 mb-6">
        <label className="block space-y-1 w-full max-w-sm">
          <span className="text-sm font-medium">Bank account</span>
          <select className={SELECT} value={account?.id ?? ""} onChange={(e) => setAccountId(e.target.value)}>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>{a.name}{a.lastFour ? ` (${a.lastFour})` : ""}</option>
            ))}
          </select>
        </label>
        {account && (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" onClick={() => setDialog("setup")}><Settings2 className="w-4 h-4 mr-2" /> Check setup</Button>
            <Button variant="outline" disabled={!account.nextNumber} onClick={() => setDialog("bills")}>
              <FileText className="w-4 h-4 mr-2" /> Pay bills
            </Button>
            <Button disabled={!account.nextNumber} onClick={() => setDialog("write")}>
              <Plus className="w-4 h-4 mr-2" /> Write a check
            </Button>
          </div>
        )}
      </div>

      {setup.isError && <p className="mb-4 text-sm text-destructive">Couldn't load check settings. Refresh the page to try again.</p>}
      {setup.isSuccess && accounts.length === 0 && (
        <p className="mb-4 text-sm text-muted-foreground">Add a bank account under Bank Accounts before writing checks.</p>
      )}
      {account && (
        <p className="mb-4 text-sm text-muted-foreground">
          {account.nextNumber
            ? `Next check number: ${account.nextNumber}`
            : "Start with Check setup: enter the number on your next blank check."}
        </p>
      )}

      <div className="bg-card rounded-xl border border-border shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <Table>
            <TableHeader className="bg-muted/50">
              <TableRow>
                <TableHead>Number</TableHead>
                <TableHead>Date</TableHead>
                <TableHead>Payee</TableHead>
                <TableHead className="hidden md:table-cell">Memo</TableHead>
                <TableHead className="text-right">Amount</TableHead>
                <TableHead>Status</TableHead>
                <TableHead></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.isLoading ? (
                <TableRow><TableCell colSpan={7} className="text-center py-8 text-muted-foreground">Loading checks...</TableCell></TableRow>
              ) : list.isError ? (
                <TableRow><TableCell colSpan={7} className="text-center py-8 text-destructive">Couldn't load checks. Refresh the page to try again.</TableCell></TableRow>
              ) : checks.length === 0 ? (
                <TableRow><TableCell colSpan={7} className="text-center py-12 text-muted-foreground">No checks written yet.</TableCell></TableRow>
              ) : (
                checks.map((c) => {
                  const paidByBank = c.bankStatus === "CLEARED" || c.bankStatus === "RECONCILED";
                  const voided = c.status === "VOID";
                  return (
                    <TableRow key={c.id} className={cn(voided && "text-muted-foreground")}>
                      <TableCell className="tabular-nums font-medium">{c.checkNumber}</TableCell>
                      <TableCell className="whitespace-nowrap">{formatDate(`${c.date}T12:00:00`)}</TableCell>
                      <TableCell>{c.payee}</TableCell>
                      <TableCell className="hidden md:table-cell text-muted-foreground">{c.memo || "—"}</TableCell>
                      <TableCell className={cn("text-right tabular-nums", voided && "line-through")}>{formatCurrency(c.amount)}</TableCell>
                      <TableCell>
                        <span className={cn(
                          "inline-flex items-center px-2 py-1 rounded-md text-xs font-medium",
                          voided ? "bg-muted text-muted-foreground" : paidByBank ? "bg-emerald-100 text-emerald-700" : "bg-blue-100 text-blue-700",
                        )}>
                          {voided ? "Void" : paidByBank ? "Cleared" : "Outstanding"}
                        </span>
                      </TableCell>
                      <TableCell className="text-right whitespace-nowrap">
                        {!voided && !paidByBank && (
                          <>
                            <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => reprint(c)}>Print</Button>
                            <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => void act(c, "reissue")}>Reissue</Button>
                            <Button variant="ghost" size="sm" className="text-destructive" disabled={busy !== null} onClick={() => void act(c, "void")}>Void</Button>
                          </>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </div>
      </div>

      {account && dialog === "setup" && <SetupDialog account={account} onClose={() => setDialog(null)} />}
      {account && dialog === "write" && <WriteDialog account={account} onClose={() => setDialog(null)} />}
      {account && dialog === "bills" && <PayBillsDialog account={account} onClose={() => setDialog(null)} />}
    </AppLayout>
  );
}
