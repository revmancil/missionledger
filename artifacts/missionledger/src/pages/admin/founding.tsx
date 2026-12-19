import React, { useCallback, useEffect, useState } from "react";
import { useLocation } from "wouter";
import { RefreshCw, Download } from "lucide-react";
import { formatUsd } from "@workspace/pricing";
import { AdminLayout } from "@/components/admin/AdminLayout";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
const API = `${BASE}/api/master-admin/founding`;

function authHeaders(): Record<string, string> {
  const token = localStorage.getItem("ml_token");
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function call(path: string, body?: unknown) {
  const res = await fetch(`${API}${path}`, {
    method: body === undefined ? "GET" : "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error([data.error || "Request failed", ...(data.problems ?? [])].join(" "));
  return data;
}

const day = (v: string | null) => (v ? new Date(v).toLocaleDateString("en-US") : "—");
const money = (cents: number) => formatUsd(Math.round(cents));
const TABS = ["Overview", "Enrollments", "Marketing", "Demo requests", "Audit history"] as const;

const panel = "rounded-xl border border-slate-800 bg-slate-900 p-4";
const button = "rounded-lg border border-slate-700 px-3 py-2 text-sm font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-40";
const input = "rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-200";

function Stat({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <div className={panel}>
      <p className="text-xs uppercase tracking-wide text-slate-500">{label}</p>
      <p className="mt-1 text-2xl font-bold text-white">{value}</p>
      {hint && <p className="mt-1 text-xs text-slate-500">{hint}</p>}
    </div>
  );
}

function Table({ title, head, rows, empty = "Nothing yet." }: { title?: string; head: string[]; rows: React.ReactNode[][]; empty?: string }) {
  return (
    <div className={panel}>
      {title && <h3 className="mb-3 text-sm font-semibold text-white">{title}</h3>}
      {rows.length === 0 ? (
        <p className="text-sm text-slate-500">{empty}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-800 text-xs uppercase text-slate-500">
                {head.map((h) => <th key={h} scope="col" className="py-2 pr-4 font-medium">{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <tr key={i} className="border-b border-slate-800/60 last:border-0">
                  {row.map((cell, j) => <td key={j} className="py-2 pr-4 align-top text-slate-300">{cell}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default function AdminFoundingPage() {
  const [, setLocation] = useLocation();
  const [tab, setTab] = useState<(typeof TABS)[number]>("Overview");
  const [summary, setSummary] = useState<any>(null);
  const [data, setData] = useState<any>(null);
  const [filters, setFilters] = useState({ search: "", status: "", plan: "" });
  const [selected, setSelected] = useState<any>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch(`${BASE}/api/auth/me`, { credentials: "include", headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : null))
      .then((user) => { if (!user?.isPlatformAdmin) setLocation("/admin/login"); })
      .catch(() => setLocation("/admin/login"));
  }, []);

  const query = new URLSearchParams(Object.entries(filters).filter(([, v]) => v)).toString();

  const load = useCallback(async () => {
    setError("");
    try {
      setSummary(await call("/summary"));
      const path = tab === "Enrollments" ? `/enrollments?${query}` : tab === "Marketing" ? "/funnel"
        : tab === "Demo requests" ? "/leads" : tab === "Audit history" ? "/audit" : null;
      setData(path ? { tab, ...(await call(path)) } : null);
    } catch (e: any) {
      setError(e.message);
    }
  }, [tab, query]);

  useEffect(() => { load(); }, [load]);

  async function act(what: () => Promise<unknown>, done: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await what();
      setNotice(done);
      await load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  const setStatus = (status: "ACTIVE" | "PAUSED" | "CLOSED") => {
    if (status === "CLOSED" && !window.confirm("Close the Founding 50 Program? Closing is permanent: it can't be reopened. Existing members keep their pricing.")) return;
    act(() => call("/status", { status }), `Program ${status.toLowerCase()}.`);
  };

  async function download() {
    setError("");
    try {
      const res = await fetch(`${API}/export.csv?${query}`, { credentials: "include", headers: authHeaders() });
      if (!res.ok) throw new Error("Export failed.");
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = `founding50-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e: any) {
      setError(e.message);
    }
  }

  async function checkStripe() {
    await act(async () => {
      const { problems } = await call("/preflight");
      if (problems.length) throw new Error(`Stripe isn't ready: ${problems.join(" ")}`);
    }, "Stripe is ready.");
  }

  const campaign = summary?.campaign;
  const status: string = campaign?.status ?? "";
  const groupRows = (rows: any[]) => rows.map((r) => [r.label ?? "Unknown", r.members, money(r.mrr_cents)]);
  const current = data?.tab === tab ? data : null;

  return (
    <AdminLayout title="Founding 50">
      <div className="space-y-6 p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-xl font-bold text-white">Founding 50 Program</h2>
            <p className="text-sm text-slate-400" role="status">Status: {status ? status.replace("_", " ") : "loading"}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button className={button} disabled={busy || status === "ACTIVE" || status === "CLOSED"} onClick={() => setStatus("ACTIVE")}>Activate</button>
            <button className={button} disabled={busy || status !== "ACTIVE"} onClick={() => setStatus("PAUSED")}>Pause</button>
            <button className={button} disabled={busy || status === "CLOSED" || !status} onClick={() => setStatus("CLOSED")}>Close permanently</button>
            <button className={button} disabled={busy} onClick={checkStripe}>Check Stripe</button>
            <button className={button} disabled={busy} onClick={() => act(() => call("/reconcile", {}), "Reconciled with Stripe.")}>
              <RefreshCw className="mr-1 inline h-4 w-4" />Reconcile
            </button>
            {status === "CLOSED" && (
              <button className={button} disabled={busy} onClick={() => {
                if (window.confirm("Email organizations on a trial that the program has closed? Each is emailed once.")) {
                  act(() => call("/closure-notice", {}), "Announcement queued.");
                }
              }}>Announce closure</button>
            )}
          </div>
        </div>

        {error && <p className="rounded-lg border border-red-900 bg-red-950/40 p-3 text-sm text-red-300" role="alert">{error}</p>}
        {notice && <p className="rounded-lg border border-emerald-900 bg-emerald-950/40 p-3 text-sm text-emerald-300" role="status">{notice}</p>}
        {summary && !summary.webhookConfigured && (
          <p className="rounded-lg border border-amber-900 bg-amber-950/40 p-3 text-sm text-amber-300">
            No Stripe webhook secret is set. Payments are still picked up by the scheduled check, but more slowly.
          </p>
        )}

        <div className="flex flex-wrap gap-1 border-b border-slate-800" role="tablist">
          {TABS.map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} onClick={() => { setTab(t); setSelected(null); }}
              className={`px-3 py-2 text-sm font-medium ${tab === t ? "border-b-2 border-red-500 text-white" : "text-slate-400 hover:text-slate-200"}`}>
              {t}
            </button>
          ))}
        </div>

        {tab === "Overview" && summary && (
          <div className="space-y-6">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Stat label="Capacity" value={campaign.capacity} />
              <Stat label="Confirmed" value={campaign.confirmed} />
              <Stat label="Reservations in progress" value={campaign.reserved} />
              <Stat label="Remaining" value={campaign.remaining} />
              <Stat label="Founding MRR" value={money(summary.revenue.mrrCents)} hint="Annual plans divided by 12" />
              <Stat label="Founding ARR" value={money(summary.revenue.arrCents)} />
              <Stat label="At standard pricing" value={money(summary.revenue.standardMrrCents)} hint="Monthly, same members" />
              <Stat label="Discounts granted" value={money(summary.revenue.discountsGrantedCents)} hint="From paid invoices" />
              <Stat label="Cancelled" value={summary.cancellations.cancelled} />
              <Stat label="Set to cancel" value={summary.cancellations.cancelling} />
              <Stat label="Failed payments" value={summary.cancellations.pastDue} />
              <Stat label="Refunded" value={summary.cancellations.refunded} />
            </div>
            <div className="grid gap-4 lg:grid-cols-3">
              <Table title="By plan" head={["Plan", "Members", "MRR"]} rows={groupRows(summary.byPlan)} />
              <Table title="By organization type" head={["Type", "Members", "MRR"]} rows={groupRows(summary.byOrgType)} />
              <Table title="By acquisition source" head={["Source", "Members", "MRR"]} rows={groupRows(summary.bySource)} />
            </div>
            <Table title="Discounts ending within 90 days" head={["#", "Organization", "Plan", "Ends"]}
              rows={summary.expiring.map((r: any) => [r.member_number, r.organization_name, `${r.plan} (${r.billing_interval}ly)`, day(r.discount_ends_at)])} />
            <Table title="Cancellations and failed payments" head={["#", "Organization", "Status", "Cancelled", "Last failed payment"]}
              rows={summary.problems.map((r: any) => [r.member_number ?? "—", r.organization_name,
                r.cancel_at_period_end && r.status !== "CANCELLED" ? `${r.status} (set to cancel)` : r.status,
                day(r.cancelled_at), day(r.last_payment_failed_at)])} />
            <Table title="Email delivery" head={["State", "Messages"]} rows={summary.emails.map((r: any) => [r.status, r.n])} />
          </div>
        )}

        {tab === "Enrollments" && (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-2">
              <input className={input} aria-label="Search organizations" placeholder="Search name or company code"
                value={filters.search} onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))} />
              <select className={input} aria-label="Status" value={filters.status} onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value }))}>
                <option value="">All statuses</option>
                {["RESERVED", "RELEASED", "ACTIVE", "PAST_DUE", "CANCELLED", "REFUNDED", "COMPLETED"].map((s) => <option key={s}>{s}</option>)}
              </select>
              <select className={input} aria-label="Plan" value={filters.plan} onChange={(e) => setFilters((f) => ({ ...f, plan: e.target.value }))}>
                <option value="">All plans</option>
                {["starter", "professional", "enterprise"].map((p) => <option key={p}>{p}</option>)}
              </select>
              <button className={button} onClick={download}><Download className="mr-1 inline h-4 w-4" />Export CSV</button>
            </div>
            <Table head={["#", "Organization", "Status", "Plan", "Price", "First payment", "Discount ends", ""]}
              empty="No enrollments match."
              rows={(current?.enrollments ?? []).map((r: any) => [
                r.memberNumber ?? "—", r.organization ?? r.companyId, r.status, `${r.plan} (${r.interval}ly)`,
                money(r.foundingPriceCents), day(r.firstPaymentAt), day(r.discountEndsAt),
                <button key="view" className="text-red-400 hover:underline" onClick={() => setSelected(r)}>View</button>,
              ])} />
            {selected && (
              <div className={panel}>
                <div className="mb-3 flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-white">{selected.organization ?? selected.companyId}</h3>
                  <button className="text-sm text-slate-400 hover:underline" onClick={() => setSelected(null)}>Close</button>
                </div>
                <dl className="grid gap-2 text-sm sm:grid-cols-2">
                  {Object.entries(selected).map(([k, v]) => (
                    <div key={k} className="flex justify-between gap-4 border-b border-slate-800/60 pb-1">
                      <dt className="text-slate-500">{k}</dt>
                      <dd className="break-all text-right text-slate-300">
                        {v === null || v === "" ? "—" : k.endsWith("Cents") ? money(v as number) : String(v)}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
            )}
          </div>
        )}

        {tab === "Marketing" && current && (
          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <Stat label="Landing page visitors" value={current.landingPageVisitors} />
              <Stat label="All marketing visitors" value={current.marketingVisitors} />
              <Stat label="Trial registrations" value={current.trialRegistrations} />
              <Stat label="Completed checkouts" value={current.completedCheckouts ?? "Not tracked"} />
              <Stat label="Paying organizations" value={current.payingOrganizations} />
              <Stat label="Trial-to-paid" value={current.trialToPaidRate === null ? "Not yet" : `${Math.round(current.trialToPaidRate * 100)}%`} />
            </div>
            <Table title="Founding revenue by source" head={["Source", "Members", "MRR"]}
              rows={current.revenueBySource.map((r: any) => [r.source, r.members, money(r.mrr_cents)])} />
            <ul className="list-disc pl-5 text-xs text-slate-500">{current.notes.map((n: string) => <li key={n}>{n}</li>)}</ul>
          </div>
        )}

        {tab === "Demo requests" && (
          <Table head={["When", "Name", "Organization", "Interest", "Email", "Message"]}
            rows={(current?.leads ?? []).map((r: any) => [day(r.created_at), r.name, r.organization, r.interest || "demo",
              <a key="m" className="text-red-400 hover:underline" href={`mailto:${r.email}`}>{r.email}</a>, r.message])} />
        )}

        {tab === "Audit history" && (
          <Table head={["When", "Action", "Organization", "By", "Details"]}
            rows={(current?.entries ?? []).map((r: any) => [new Date(r.created_at).toLocaleString("en-US"), r.action,
              r.organization_name ?? "—", r.actor_type.replace("_", " ").toLowerCase(),
              <code key="d" className="break-all text-xs text-slate-400">{JSON.stringify(r.details)}</code>])} />
        )}
      </div>
    </AdminLayout>
  );
}
