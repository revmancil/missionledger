/** What someone without finance access sees: how much came in, never from whom. */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AppLayout } from "@/components/layout/AppLayout";
import { useAuth } from "@/hooks/use-auth";
import { givingNavLabel } from "@/lib/org-terminology";
import { memberApi, filterClass } from "./api";

interface Summary {
  totalGiven: number;
  giftCount: number;
  giverCount: number;
  byFund: { label: string; total: number; count: number }[];
  byMonth: { label: string; total: number; count: number }[];
}

const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
const month = (ym: string) => new Date(`${ym}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric" });

export function GivingTotals() {
  const { user } = useAuth();
  const thisYear = new Date().getFullYear();
  const [year, setYear] = useState(thisYear);
  const { data, error } = useQuery({
    queryKey: ["giving-summary", year],
    queryFn: () => memberApi<Summary>(`/api/donors/summary?year=${year}`),
    retry: false,
  });

  const table = (title: string, rows: Summary["byFund"], label: (s: string) => string) => (
    <section className="rounded-xl border border-border bg-card p-4">
      <h2 className="mb-2 font-semibold">{title}</h2>
      {rows.length === 0 && <p className="text-sm text-muted-foreground">No gifts recorded.</p>}
      {rows.map((r) => (
        <div key={r.label} className="flex justify-between gap-3 border-t border-border/60 py-1.5 text-sm">
          <span>{label(r.label)}</span>
          <span className="tabular-nums">{money(r.total)}</span>
        </div>
      ))}
    </section>
  );

  return (
    <AppLayout title={givingNavLabel(user?.organizationType)}>
      <p className="mb-4 text-sm text-muted-foreground">Totals only. Seeing who gave requires finance access.</p>
      <select aria-label="Year" className={`${filterClass} mb-4`} value={year} onChange={(e) => setYear(Number(e.target.value))}>
        {Array.from({ length: 7 }, (_, i) => thisYear - i).map((y) => <option key={y} value={y}>{y}</option>)}
      </select>
      {error && <p className="text-sm text-destructive">{(error as Error).message}</p>}
      {data && (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-3">
            {[["Given", money(data.totalGiven)], ["Gifts", data.giftCount], ["Givers", data.giverCount]].map(([label, value]) => (
              <div key={label} className="rounded-xl border border-border bg-card p-4">
                <p className="text-xs uppercase tracking-wider text-muted-foreground">{label}</p>
                <p className="text-2xl font-semibold tabular-nums">{value}</p>
              </div>
            ))}
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            {table("By fund", data.byFund, (s) => s)}
            {table("By month", data.byMonth, month)}
          </div>
        </div>
      )}
    </AppLayout>
  );
}
