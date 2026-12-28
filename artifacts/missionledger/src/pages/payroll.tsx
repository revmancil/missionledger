/** Payroll is run in Gusto. Here it is connected, and each payroll is recorded in the books. */
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AppLayout } from "@/components/layout/AppLayout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { authJsonFetch, readJsonSafe } from "@/lib/auth-fetch";

async function gusto<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const res = await authJsonFetch(`/api/gusto${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data = await readJsonSafe<any>(res);
  if (!res.ok) throw new Error(data?.message ?? data?.error ?? "Something went wrong. Try again.");
  return data as T;
}

interface Account { id: string; code: string; name: string; type: "EXPENSE" | "LIABILITY" }
interface Status {
  configured: boolean; demo: boolean; connected: boolean; companyName: string | null;
  postFrom: string | null; fundId: string | null; accounts: Account[]; funds: { id: string; name: string }[];
}
interface Payroll {
  id: string; checkDate: string; periodStart: string | null; periodEnd: string | null; offCycle: boolean;
  gross: number; employerTaxes: number; netPay: number; entry: string | null; beforeStart: boolean;
}
interface Part { key: string; label: string; amount: number; accountId: string | null }
interface Preview {
  lines: (Part & { side: "debit" | "credit" })[];
  byPayType: Part[];
  byPerson: Part[];
  missing: string[];
}

const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
const usDate = (d: string | null) => (d ? `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}` : "—");
const selectClass = "h-9 w-full min-w-48 rounded-md border border-input bg-background px-2 text-sm";

function AccountRows({ parts, type, accounts, blank, onChoose }: {
  parts: Part[]; type: Account["type"]; accounts: Account[]; blank: string; onChoose: (key: string, accountId: string) => void;
}) {
  return (
    <>
      {parts.map((p) => (
        <tr key={p.key} className="border-b border-border last:border-0">
          <td className="p-2">{p.label}</td>
          <td className="p-2 text-right tabular-nums">{money(p.amount)}</td>
          <td className="p-2">
            <select aria-label={`Account for ${p.label}`} className={selectClass} value={p.accountId ?? ""} onChange={(e) => onChoose(p.key, e.target.value)}>
              <option value="">{blank}</option>
              {accounts.filter((a) => a.type === type).map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
            </select>
          </td>
        </tr>
      ))}
    </>
  );
}

function Review({ payroll, status, onDone }: { payroll: Payroll; status: Status; onDone: () => void }) {
  const queries = useQueryClient();
  const { data, error } = useQuery({
    queryKey: ["gusto-payroll", payroll.id],
    queryFn: () => gusto<Preview>(`/payrolls/${payroll.id}`),
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const choose = useMutation({
    mutationFn: (choice: Record<string, string>) => gusto("/settings", "PUT", { accounts: choice }),
    onSuccess: () => queries.invalidateQueries({ queryKey: ["gusto-payroll"] }),
    onError: (e: Error) => toast.error(e.message),
  });
  const record = useMutation({
    mutationFn: () => gusto<{ entry: string }>(`/payrolls/${payroll.id}/record`, "POST"),
    onSuccess: (done) => {
      toast.success(`Recorded as journal entry ${done.entry}.`);
      // Reports and balances change too.
      queries.invalidateQueries();
      onDone();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const onChoose = (key: string, accountId: string) => choose.mutate({ [key]: accountId });
  const side = (which: "debit" | "credit") => (data?.lines ?? []).filter((l) => l.side === which);
  const table = (title: string, rows: React.ReactNode) => (
    <div>
      <h3 className="mb-1 text-sm font-semibold">{title}</h3>
      <table className="w-full text-sm"><tbody>{rows}</tbody></table>
    </div>
  );

  return (
    <div className="space-y-4 rounded-xl border border-border bg-card p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-semibold">Payroll paid {usDate(payroll.checkDate)}</h2>
        <Button size="sm" variant="ghost" onClick={onDone}>Close</Button>
      </div>
      {error && <p className="text-sm text-destructive">{(error as Error).message}</p>}
      {!data && !error && <p className="text-muted-foreground">Loading…</p>}
      {data && (
        <>
          {table("What it cost (expense accounts)", <AccountRows parts={side("debit")} type="EXPENSE" accounts={status.accounts} blank="Choose an account" onChoose={onChoose} />)}
          <details className="text-sm">
            <summary className="cursor-pointer text-muted-foreground">Split wages by pay type or person</summary>
            <p className="my-2 text-muted-foreground">
              For example, send a housing allowance or the pastor's salary to its own account. A pay type's account comes first,
              then a person's, then the one for wages.
            </p>
            {table("By pay type", <AccountRows parts={data.byPayType} type="EXPENSE" accounts={status.accounts} blank="Same as above" onChoose={onChoose} />)}
            {table("By person", <AccountRows parts={data.byPerson} type="EXPENSE" accounts={status.accounts} blank="Same as above" onChoose={onChoose} />)}
          </details>
          {table("What is to be paid (liability accounts)", <AccountRows parts={side("credit")} type="LIABILITY" accounts={status.accounts} blank="Choose an account" onChoose={onChoose} />)}
          {!status.accounts.some((a) => a.type === "LIABILITY") && (
            <p className="text-sm">Add a liability account named Payroll Clearing on the Chart of Accounts page first.</p>
          )}
          <p className="text-sm text-muted-foreground">
            When Gusto's withdrawals show on your bank statement, record them against the same liability account, not as
            expenses, so payroll isn't counted twice.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Button disabled={!!data.missing.length || record.isPending || choose.isPending} onClick={() => record.mutate()}>
              {record.isPending ? "Recording…" : "Record in the books"}
            </Button>
            {!!data.missing.length && <span className="text-sm text-muted-foreground">Still needs an account: {data.missing.join(", ")}</span>}
          </div>
        </>
      )}
    </div>
  );
}

export default function PayrollPage() {
  const queries = useQueryClient();
  const [reviewing, setReviewing] = useState<Payroll | null>(null);
  const returned = useRef(false);

  const { data: status, error } = useQuery({
    queryKey: ["gusto-status"],
    queryFn: () => gusto<Status>("/status"),
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const payrolls = useQuery({
    queryKey: ["gusto-payrolls", status?.postFrom],
    queryFn: () => gusto<{ payrolls: Payroll[] }>("/payrolls"),
    enabled: !!status?.connected && status.configured,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const refresh = () => queries.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith("gusto") });
  const act = useMutation({
    mutationFn: (run: () => Promise<unknown>) => run(),
    onSuccess: refresh,
    onError: (e: Error) => toast.error(e.message),
  });

  // Coming back from Gusto: hand over the code once, then drop it from the address bar.
  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const code = query.get("code");
    const state = query.get("state");
    if (!code || !state || returned.current) return;
    returned.current = true;
    window.history.replaceState(null, "", window.location.pathname);
    act.mutate(async () => {
      await gusto("/callback", "POST", { code, state });
      toast.success("Gusto is connected.");
    });
  }, []);

  const connect = () =>
    act.mutate(async () => {
      const { url } = await gusto<{ url: string }>("/connect", "POST");
      window.location.assign(url);
    });

  return (
    <AppLayout title="Payroll">
      <div className="max-w-5xl space-y-4">
        {error && <p className="text-muted-foreground">{(error as Error).message}</p>}
        {status && !status.configured && (
          <p className="rounded-xl border border-border bg-card p-4 text-sm">The Gusto connection isn't available yet.</p>
        )}
        {status?.configured && !status.connected && (
          <div className="space-y-3 rounded-xl border border-border bg-card p-4 text-sm">
            <p>
              Keep running payroll and paying staff in Gusto. Connect your Gusto account and record each payroll in your books
              here. You need to be a primary or full-access admin in Gusto.
            </p>
            <Button disabled={act.isPending} onClick={connect}>Connect Gusto</Button>
          </div>
        )}
        {status?.configured && status.connected && (
          <>
            <div className="flex flex-wrap items-end justify-between gap-3 rounded-xl border border-border bg-card p-4">
              <div>
                <p className="font-semibold">{status.companyName ?? "Gusto company"}</p>
                <p className="text-xs text-muted-foreground">Connected to Gusto{status.demo ? " (demo system)" : ""}</p>
              </div>
              <label className="text-sm">
                Record payrolls paid on or after
                <Input
                  type="date"
                  className="mt-1"
                  value={status.postFrom ?? ""}
                  onChange={(e) => e.target.value && act.mutate(() => gusto("/settings", "PUT", { postFrom: e.target.value }))}
                />
              </label>
              <label className="text-sm">
                Fund
                <select
                  className={`${selectClass} mt-1`}
                  value={status.fundId ?? ""}
                  onChange={(e) => act.mutate(() => gusto("/settings", "PUT", { fundId: e.target.value }))}
                >
                  <option value="">No fund</option>
                  {status.funds.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                </select>
              </label>
              <Button size="sm" variant="outline" disabled={act.isPending} onClick={() => act.mutate(() => gusto("/connection", "DELETE"))}>
                Disconnect
              </Button>
            </div>
            {!status.postFrom && (
              <p className="rounded-xl border border-border bg-card p-4 text-sm">
                Choose a start date first. Pick a date after the last payroll already in your books, for example from imported bank
                statements, so none is counted twice.
              </p>
            )}
            {reviewing && <Review key={reviewing.id} payroll={reviewing} status={status} onDone={() => { setReviewing(null); refresh(); }} />}
            {payrolls.error && <p className="text-sm text-destructive">{(payrolls.error as Error).message}</p>}
            {payrolls.isLoading && <p className="text-muted-foreground">Loading payrolls…</p>}
            {payrolls.data && (
              <div className="overflow-x-auto rounded-xl border border-border bg-card">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border text-left text-xs uppercase tracking-wider text-muted-foreground">
                      <th className="p-3">Pay date</th>
                      <th className="p-3">Pay period</th>
                      <th className="p-3 text-right">Gross pay</th>
                      <th className="p-3 text-right">Employer taxes</th>
                      <th className="p-3 text-right">Net pay</th>
                      <th className="p-3">In the books</th>
                    </tr>
                  </thead>
                  <tbody>
                    {payrolls.data.payrolls.map((p) => (
                      <tr key={p.id} className="border-b border-border last:border-0">
                        <td className="p-3 whitespace-nowrap">{usDate(p.checkDate)}{p.offCycle ? " (off-cycle)" : ""}</td>
                        <td className="p-3 whitespace-nowrap">{usDate(p.periodStart)} to {usDate(p.periodEnd)}</td>
                        <td className="p-3 text-right tabular-nums">{money(p.gross)}</td>
                        <td className="p-3 text-right tabular-nums">{money(p.employerTaxes)}</td>
                        <td className="p-3 text-right tabular-nums">{money(p.netPay)}</td>
                        <td className="p-3 whitespace-nowrap">
                          {p.entry ? p.entry : p.beforeStart ? <span className="text-muted-foreground">Before start date</span> : (
                            <Button size="sm" variant="outline" onClick={() => setReviewing(p)}>Review</Button>
                          )}
                        </td>
                      </tr>
                    ))}
                    {!payrolls.data.payrolls.length && (
                      <tr><td colSpan={6} className="p-4 text-muted-foreground">Gusto has no processed payrolls in the last ten months.</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
    </AppLayout>
  );
}
