import { useState } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { getGetVendorsQueryKey } from "@workspace/api-client-react";
import { AppLayout } from "@/components/layout/AppLayout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { AlertTriangle, FileCheck2, Search, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { authJsonFetch, readJsonSafe } from "@/lib/auth-fetch";
import { cn, formatDate } from "@/lib/utils";
import { W9Dialog } from "@/components/vendors/W9Dialog";
import { FilingTab } from "@/components/form1099/FilingTab";
import { useEntitlements } from "@/hooks/use-entitlements";

type Status = "MISSING_W9" | "MISSING_TAX_ID" | "REVIEW" | "READY" | "CLOSE" | "UNDER" | "NOT_REQUIRED";
type Treatment = "AUTO" | "NEC" | "MISC_RENT" | "NOT_REQUIRED";
type Source = "TRANSACTION" | "EXPENSE" | "BILL_PAYMENT";

interface PaymentLine {
  source: Source;
  recordId: string;
  date: string;
  description: string;
  amount: number;
  excluded: string | null;
  possibleDuplicate: boolean;
}

interface VendorRow {
  id: string;
  name: string;
  treatment: Treatment;
  w9Classification: string | null;
  hasTaxId: boolean;
  taxIdMasked: string | null;
  total: number;
  paymentCount: number;
  possibleDuplicates: number;
  status: Status;
  payments: PaymentLine[];
}

interface UnmatchedPayee {
  key: string;
  payee: string;
  total: number;
  paymentCount: number;
  suggestedVendorId: string | null;
}

interface Report {
  year: number;
  years: number[];
  threshold: { dollars: number; provisional: boolean };
  vendors: VendorRow[];
  unmatchedPayees: UnmatchedPayee[];
  noVendor: { count: number; total: number };
  /** Missing while the server is still on the version before this. */
  skipped?: Record<"cards" | "transfers", { count: number; total: number }>;
  sortedPayees: { key: string; payee: string; vendorId: string | null; vendorName: string | null }[];
}

class RequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function request(path: string, method: string, body?: unknown): Promise<any> {
  const res = await authJsonFetch(path, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data = await readJsonSafe<any>(res);
  if (!res.ok) throw new RequestError(data?.message || data?.error || "Something went wrong. Try again.", res.status);
  return data;
}

const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
const wholeMoney = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const day = (ymd: string) => formatDate(`${ymd}T12:00:00`);
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const NEEDS_1099: Status[] = ["MISSING_W9", "MISSING_TAX_ID", "REVIEW", "READY"];
const ORDER: Status[] = ["MISSING_W9", "MISSING_TAX_ID", "REVIEW", "READY", "CLOSE", "UNDER", "NOT_REQUIRED"];

function statusLabel(v: VendorRow, threshold: number): { label: string; className: string } {
  switch (v.status) {
    case "MISSING_W9": return { label: "Get a W-9", className: "bg-red-100 text-red-700" };
    case "MISSING_TAX_ID": return { label: "Add SSN or EIN", className: "bg-amber-100 text-amber-800" };
    case "REVIEW": return { label: "Ask your accountant", className: "bg-amber-100 text-amber-800" };
    case "READY": return { label: "Ready", className: "bg-emerald-100 text-emerald-700" };
    case "CLOSE": return { label: `Close to ${wholeMoney(threshold)}`, className: "bg-blue-100 text-blue-700" };
    case "UNDER": return { label: `Under ${wholeMoney(threshold)}`, className: "bg-muted text-muted-foreground" };
    case "NOT_REQUIRED":
      return { label: v.treatment === "NOT_REQUIRED" ? "No 1099" : "No 1099 (corporation)", className: "bg-muted text-muted-foreground" };
  }
}

const SOURCE_LABELS: Record<Source, string> = {
  TRANSACTION: "Bank register",
  EXPENSE: "Expense",
  BILL_PAYMENT: "Bill payment",
};

const EXCLUSION_LABELS: Record<string, string> = {
  CARD_ACCOUNT: "Paid from a credit card account",
  CARD: "Paid by card or PayPal",
  REIMBURSEMENT: "Reimbursement",
  DUPLICATE: "Duplicate",
  OTHER: "Left out",
};

const selectClass =
  "h-9 rounded-md border border-input bg-background px-2 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50";

function VendorDetails({
  vendor,
  year,
  onClose,
  onChange,
}: {
  vendor: VendorRow;
  year: number;
  onClose: () => void;
  onChange: (action: () => Promise<unknown>) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await onChange(action);
    } finally {
      setBusy(false);
    }
  };
  const setReason = (p: PaymentLine, reason: string | null) =>
    run(() => request("/api/1099s/payments", "PUT", { vendorId: vendor.id, source: p.source, recordId: p.recordId, reason }));

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-[640px] max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{vendor.name}</DialogTitle>
          <DialogDescription>
            {money(vendor.total)} counted toward a {year} 1099, from {count(vendor.paymentCount, "payment")}.
          </DialogDescription>
        </DialogHeader>

        <label className="block space-y-1">
          <span className="text-sm font-medium">Does this vendor get a 1099?</span>
          <select
            className={cn(selectClass, "w-full")}
            value={vendor.treatment}
            disabled={busy}
            onChange={(e) => void run(() => request(`/api/1099s/vendors/${vendor.id}`, "PUT", { treatment: e.target.value }))}
          >
            <option value="AUTO">Decide from the total and the W-9 (recommended)</option>
            <option value="NEC">Yes, a 1099-NEC (services, including law firms)</option>
            <option value="MISC_RENT">Yes, a 1099-MISC (rent)</option>
            <option value="NOT_REQUIRED">No 1099 for this vendor</option>
          </select>
          <span className="block text-xs text-muted-foreground">
            Corporations usually don't get one, but law firms do even if they're incorporated.
          </span>
        </label>

        <div>
          <h3 className="mb-2 text-sm font-medium">Payments in {year}</h3>
          {vendor.payments.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border py-6 text-center text-sm text-muted-foreground">
              No payments to this vendor are recorded in {year}.
            </p>
          ) : (
            <ul className="space-y-2">
              {vendor.payments.map((p) => (
                <li key={`${p.source}-${p.recordId}`} className={cn("rounded-lg border border-border p-3", p.excluded && "bg-muted/40")}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className={cn("break-words text-sm", p.excluded ? "text-muted-foreground" : "text-foreground")}>{p.description}</p>
                      <p className="mt-0.5 text-xs text-muted-foreground">{day(p.date)} · {SOURCE_LABELS[p.source]}</p>
                    </div>
                    <span className={cn("shrink-0 text-sm font-medium tabular-nums", p.excluded && "text-muted-foreground line-through")}>
                      {money(p.amount)}
                    </span>
                  </div>
                  {p.possibleDuplicate && !p.excluded && (
                    <p className="mt-2 flex items-start gap-1.5 text-xs text-amber-700">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      This may be the same payment as another one here for {money(p.amount)}. If so, mark one as a duplicate.
                    </p>
                  )}
                  <div className="mt-2 flex justify-end">
                    {p.excluded === "CARD_ACCOUNT" || p.excluded === "CARD_PURCHASE" ? (
                      <span className="text-xs text-muted-foreground">
                        Not counted: {p.excluded === "CARD_PURCHASE" ? "paid by card" : "paid from a credit card account"}
                      </span>
                    ) : p.excluded ? (
                      <span className="flex items-center gap-3 text-xs text-muted-foreground">
                        Not counted: {EXCLUSION_LABELS[p.excluded] ?? p.excluded}
                        <button type="button" className="font-medium text-primary underline underline-offset-2 disabled:opacity-50" disabled={busy} onClick={() => void setReason(p, null)}>
                          Count it
                        </button>
                      </span>
                    ) : (
                      <select
                        className={cn(selectClass, "h-8 text-xs")}
                        value=""
                        disabled={busy}
                        aria-label={`Leave out ${p.description}`}
                        onChange={(e) => { if (e.target.value) void setReason(p, e.target.value); }}
                      >
                        <option value="">Don't count this…</option>
                        <option value="DUPLICATE">It's a duplicate</option>
                        <option value="CARD">It was paid by card or PayPal</option>
                        <option value="REIMBURSEMENT">It was a reimbursement</option>
                        <option value="OTHER">Another reason</option>
                      </select>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function PayeeRow({
  payee,
  vendors,
  onChange,
}: {
  payee: UnmatchedPayee;
  vendors: VendorRow[];
  onChange: (action: () => Promise<unknown>) => Promise<void>;
}) {
  const [choice, setChoice] = useState(payee.suggestedVendorId ?? "");
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await onChange(action);
    } finally {
      setBusy(false);
    }
  };
  const match = () =>
    run(async () => {
      let vendorId = choice;
      if (choice === "__new__") {
        const created = await request("/api/vendors", "POST", { name: payee.payee });
        vendorId = created.id;
      }
      await request("/api/1099s/payees", "PUT", { payee: payee.payee, vendorId });
    });

  return (
    <li className="flex flex-col gap-3 p-4 lg:flex-row lg:items-center">
      <div className="min-w-0 flex-1">
        <p className="break-words text-sm font-medium text-foreground">{payee.payee}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {money(payee.total)} in {count(payee.paymentCount, "payment")}
          {payee.suggestedVendorId && choice === payee.suggestedVendorId ? " · suggested match" : ""}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select className={cn(selectClass, "w-full sm:w-56")} value={choice} disabled={busy} onChange={(e) => setChoice(e.target.value)} aria-label={`Vendor for ${payee.payee}`}>
          <option value="">Which vendor is this?</option>
          <option value="__new__">+ Add as a new vendor</option>
          {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
        </select>
        <Button size="sm" disabled={busy || !choice} onClick={() => void match()}>Match</Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => request("/api/1099s/payees", "PUT", { payee: payee.payee, vendorId: null }))}>
          Not a 1099 payee
        </Button>
      </div>
    </li>
  );
}

type Filter = "ALL" | "NEEDS" | "MISSING_W9" | "CLOSE";

export default function Form1099sPage() {
  const queryClient = useQueryClient();
  const { enterprise } = useEntitlements();
  const [year, setYear] = useState<number | null>(null);
  const [tab, setTab] = useState<"vendors" | "payees" | "filing">("vendors");
  const [filter, setFilter] = useState<Filter>("ALL");
  const [search, setSearch] = useState("");
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const [w9VendorId, setW9VendorId] = useState<string | null>(null);

  const query = useQuery<Report, RequestError>({
    queryKey: ["1099s", year],
    queryFn: () => request(year === null ? "/api/1099s" : `/api/1099s?year=${year}`, "GET"),
    placeholderData: keepPreviousData,
    retry: false,
  });

  /** Runs a change, then reloads the list so every total on the page reflects it. */
  const change = async (action: () => Promise<unknown>) => {
    try {
      await action();
    } catch (err: any) {
      toast.error(err.message || "Something went wrong. Try again.");
    }
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["1099s"] }),
      queryClient.invalidateQueries({ queryKey: getGetVendorsQueryKey() }),
    ]);
  };

  if (query.isError && !query.data) {
    return (
      <AppLayout title="1099s">
        <div className="mx-auto max-w-md rounded-xl border border-border bg-card p-8 text-center">
          <FileCheck2 className="mx-auto mb-3 h-10 w-10 text-muted-foreground/40" />
          <p className="text-sm text-muted-foreground">
            {query.error.status === 403 ? query.error.message : "The 1099 list couldn't be loaded. Refresh the page to try again."}
          </p>
        </div>
      </AppLayout>
    );
  }

  const report = query.data;
  if (!report) {
    return (
      <AppLayout title="1099s">
        <p className="py-16 text-center text-sm text-muted-foreground">Adding up this year's payments…</p>
      </AppLayout>
    );
  }

  const threshold = report.threshold.dollars;
  const inFilter = (v: VendorRow, f: Filter) =>
    f === "ALL" || (f === "NEEDS" ? NEEDS_1099.includes(v.status) : v.status === f);
  const term = search.trim().toLowerCase();
  const rows = report.vendors
    .filter((v) => inFilter(v, filter) && (!term || v.name.toLowerCase().includes(term)))
    .sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || b.total - a.total || a.name.localeCompare(b.name));

  const cards: { id: Filter; label: string }[] = [
    { id: "NEEDS", label: "Need a 1099" },
    { id: "MISSING_W9", label: "Still need a W-9" },
    { id: "CLOSE", label: `Close to ${wholeMoney(threshold)}` },
    { id: "ALL", label: "All vendors" },
  ];
  const unmatchedTotal = report.unmatchedPayees.reduce((sum, p) => sum + p.total, 0);
  const details = report.vendors.find((v) => v.id === detailsId) ?? null;
  const w9Vendor = report.vendors.find((v) => v.id === w9VendorId) ?? null;

  return (
    <AppLayout title="1099s">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          Vendors paid {wholeMoney(threshold)} or more in {report.year} generally need a 1099.
          {report.threshold.provisional && " The IRS adjusts this amount for inflation starting in 2027, so check the current figure."}
        </p>
        <label className="flex items-center gap-2 text-sm font-medium">
          Tax year
          <select className={selectClass} value={report.year} onChange={(e) => setYear(Number(e.target.value))}>
            {report.years.map((y) => <option key={y} value={y}>{y}</option>)}
          </select>
        </label>
      </div>

      <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {cards.map((c) => (
          <button
            key={c.id}
            type="button"
            aria-pressed={tab === "vendors" && filter === c.id}
            onClick={() => { setTab("vendors"); setFilter(c.id); }}
            className={cn(
              "rounded-xl border bg-card p-4 text-left shadow-sm transition-colors hover:border-primary/50",
              tab === "vendors" && filter === c.id ? "border-primary ring-1 ring-primary/20" : "border-border",
            )}
          >
            <span className="block text-2xl font-bold tabular-nums text-foreground">
              {report.vendors.filter((v) => inFilter(v, c.id)).length}
            </span>
            <span className="mt-1 block text-xs text-muted-foreground">{c.label}</span>
          </button>
        ))}
      </div>

      {report.unmatchedPayees.length > 0 && tab === "vendors" && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-amber-900">
          <AlertTriangle className="h-5 w-5 shrink-0" />
          <p className="min-w-[12rem] flex-1 text-sm">
            <span className="font-medium">{money(unmatchedTotal)} in bank payments isn't matched to a vendor yet</span>, so it isn't in
            these totals. Match {report.unmatchedPayees.length === 1 ? "the payee" : `the ${report.unmatchedPayees.length} payees`} to be sure nobody is missed.
          </p>
          <Button size="sm" variant="outline" className="bg-white" onClick={() => setTab("payees")}>Match payees</Button>
        </div>
      )}
      {report.noVendor.count > 0 && tab === "vendors" && (
        <div className="mb-4 flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-amber-900">
          <AlertTriangle className="h-5 w-5 shrink-0" />
          <p className="text-sm">
            <span className="font-medium">
              {count(report.noVendor.count, "expense or bill payment", "expenses and bill payments")} ({money(report.noVendor.total)}) {report.noVendor.count === 1 ? "has" : "have"} no vendor
            </span>
            , so {report.noVendor.count === 1 ? "it isn't" : "they aren't"} counted for anyone. Add the vendor on the Expenses or Bills page.
          </p>
        </div>
      )}

      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex w-fit max-w-full flex-wrap items-center gap-1 rounded-lg bg-muted p-1">
          {([["vendors", "Vendors"], ["payees", `Bank payees to match (${report.unmatchedPayees.length})`], ["filing", "Filing"]] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={cn(
                "rounded-md px-4 py-1.5 text-sm font-medium transition-colors",
                tab === id ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        {tab === "vendors" && (
          <div className="relative w-full sm:max-w-xs">
            <Search className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input placeholder="Search vendors..." className="bg-card pl-9" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
        )}
      </div>

      {tab === "filing" ? (
        <FilingTab
          key={report.year}
          year={report.year}
          onW9={setW9VendorId}
          onVendor={setDetailsId}
          onMatchPayees={() => setTab("payees")}
        />
      ) : tab === "vendors" ? (
        <div className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader className="bg-muted/50">
                <TableRow>
                  <TableHead>Vendor</TableHead>
                  <TableHead className="text-right">Paid in {report.year}</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>W-9</TableHead>
                  <TableHead className="w-[110px]"></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={5} className="py-12 text-center text-sm text-muted-foreground">
                      {report.vendors.length === 0 ? "No vendors yet. Add them on the Vendors page, or match your bank payees." : "No vendors in this group."}
                    </TableCell>
                  </TableRow>
                ) : rows.map((v) => {
                  const badge = statusLabel(v, threshold);
                  return (
                    <TableRow key={v.id}>
                      <TableCell className="font-medium">
                        {v.name}
                        {v.possibleDuplicates > 0 && (
                          <span className="mt-1 flex items-center gap-1 text-xs font-normal text-amber-700">
                            <AlertTriangle className="h-3 w-3" /> Possible double count
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{money(v.total)}</TableCell>
                      <TableCell>
                        <span className={cn("inline-flex whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium", badge.className)}>{badge.label}</span>
                      </TableCell>
                      <TableCell>
                        {v.w9Classification ? (
                          <button type="button" onClick={() => setW9VendorId(v.id)} className="inline-flex items-center rounded-md bg-emerald-100 px-2 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-200" aria-label={`View W-9 for ${v.name}`}>
                            On file
                          </button>
                        ) : (
                          <button type="button" onClick={() => setW9VendorId(v.id)} className="whitespace-nowrap text-xs font-medium text-primary underline underline-offset-2" aria-label={`Add W-9 for ${v.name}`}>
                            Add W-9
                          </button>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        <Button size="sm" variant="outline" onClick={() => setDetailsId(v.id)} aria-label={`Payments to ${v.name}`}>Payments</Button>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </div>
      ) : (
        <div className="space-y-6">
          <div className="rounded-xl border border-border bg-card shadow-sm">
            {report.unmatchedPayees.length === 0 ? (
              <p className="py-12 text-center text-sm text-muted-foreground">Every bank payment in {report.year} is sorted.</p>
            ) : (
              <>
                <p className="border-b border-border p-4 text-sm text-muted-foreground">
                  These names came from your bank register without a vendor on them. Match each one once and it's counted, including
                  future payments to the same name. Stores, utilities and the like can be marked "Not a 1099 payee."
                </p>
                <ul className="divide-y divide-border">
                  {report.unmatchedPayees.map((p) => (
                    <PayeeRow key={p.key} payee={p} vendors={report.vendors} onChange={change} />
                  ))}
                </ul>
              </>
            )}
          </div>

          {report.skipped && report.skipped.cards.count + report.skipped.transfers.count > 0 && (
            <p className="text-sm text-muted-foreground">
              Not listed:{" "}
              {[
                report.skipped.cards.count > 0 &&
                  `${count(report.skipped.cards.count, "card purchase")} (${money(report.skipped.cards.total)}), which the card company reports`,
                report.skipped.transfers.count > 0 &&
                  `${count(report.skipped.transfers.count, "transfer")} (${money(report.skipped.transfers.total)}) from your bank statements`,
              ].filter(Boolean).join(", and ")}
              .
            </p>
          )}

          {report.sortedPayees.length > 0 && (
            <div>
              <h3 className="mb-2 text-sm font-medium">Already sorted</h3>
              <ul className="divide-y divide-border rounded-xl border border-border bg-card shadow-sm">
                {report.sortedPayees.map((p) => (
                  <li key={p.key} className="flex items-center justify-between gap-3 px-4 py-2.5">
                    <p className="min-w-0 text-sm">
                      <span className="break-words font-medium">{p.payee}</span>
                      <span className="text-muted-foreground"> — {p.vendorName ?? "not a 1099 payee"}</span>
                    </p>
                    <Button size="sm" variant="ghost" onClick={() => void change(() => request("/api/1099s/payees", "DELETE", { key: p.key }))} aria-label={`Undo ${p.payee}`}>
                      <Undo2 className="mr-1.5 h-3.5 w-3.5" /> Undo
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      <p className="mt-6 text-xs text-muted-foreground">
        This counts payments recorded in MissionLedger from January 1 through December 31, {report.year}. It's a working list to help
        you prepare. Check anything unusual with your accountant.
      </p>

      {details && <VendorDetails vendor={details} year={report.year} onClose={() => setDetailsId(null)} onChange={change} />}
      <W9Dialog
        key={w9VendorId ?? "closed"}
        vendor={w9Vendor}
        canAdd={enterprise}
        onClose={() => setW9VendorId(null)}
      />
    </AppLayout>
  );
}
