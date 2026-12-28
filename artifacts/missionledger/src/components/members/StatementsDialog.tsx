import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useAuth } from "@/hooks/use-auth";
import { givingStatementDisclaimer, givingStatementTitle } from "@/lib/org-terminology";
import { statementsPdf, type Statement } from "@/lib/statementsPdf";
import { memberApi } from "./api";

interface Statements {
  year: number;
  givers: Statement[];
  warnings: {
    missingAddress: string[];
    sharedNames: { name: string; gifts: number }[];
    unnamedDeposits: { count: number; total: number };
  };
}

const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

/** The names that need attention, with the rest counted so a long list stays readable. */
function names(list: string[]) {
  return list.length > 8 ? `${list.slice(0, 8).join(", ")} and ${list.length - 8} more` : list.join(", ");
}

export function StatementsDialog({ onClose }: { onClose: () => void }) {
  const { user } = useAuth();
  const now = new Date();
  // Statements are mostly run early in the year for the year just ended.
  const [year, setYear] = useState(now.getMonth() < 6 ? now.getFullYear() - 1 : now.getFullYear());
  const { data, error, isLoading } = useQuery({
    queryKey: ["statements", year],
    queryFn: () => memberApi<Statements>(`/api/donors/statements?year=${year}`),
    retry: false,
  });

  function download() {
    if (!data) return;
    statementsPdf(data.givers, {
      organization: user?.companyName ?? "",
      year: data.year,
      title: givingStatementTitle(user?.organizationType),
      disclaimer: givingStatementDisclaimer(user?.organizationType),
    }).save(`giving-statements-${data.year}.pdf`);
  }

  const w = data?.warnings;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-[560px] max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Year-end statements</DialogTitle>
          <DialogDescription>One PDF for everyone, each person starting on a new page.</DialogDescription>
        </DialogHeader>
        <label className="flex items-center gap-2 text-sm">
          Year
          <select className="h-9 rounded-md border border-input bg-background px-2" value={year} onChange={(e) => setYear(Number(e.target.value))}>
            {Array.from({ length: 7 }, (_, i) => now.getFullYear() - i).map((y) => <option key={y} value={y}>{y}</option>)}
          </select>
        </label>
        {isLoading && <p className="text-sm text-muted-foreground">Checking gifts…</p>}
        {error && <p className="text-sm text-destructive">{(error as Error).message}</p>}
        {data && w && (
          <div className="space-y-3 text-sm">
            <p>
              <strong>{data.givers.length}</strong> {data.givers.length === 1 ? "statement" : "statements"},{" "}
              {money(data.givers.reduce((s, g) => s + g.total, 0))} in total.
            </p>
            {w.unnamedDeposits.count > 0 && (
              <p className="rounded-md border border-amber-200 bg-amber-50 p-3 text-amber-900">
                <strong>Income with no giver named: {w.unnamedDeposits.count} ({money(w.unnamedDeposits.total)}).</strong>{" "}
                It is on no one's statement. Some of it may not be gifts.
              </p>
            )}
            {w.sharedNames.length > 0 && (
              <p className="rounded-md border border-amber-200 bg-amber-50 p-3 text-amber-900">
                <strong>Left out because more than one person has the name:</strong>{" "}
                {names(w.sharedNames.map((s) => `${s.name} (${s.gifts} ${s.gifts === 1 ? "gift" : "gifts"})`))}
              </p>
            )}
            {w.missingAddress.length > 0 && (
              <p className="rounded-md border border-amber-200 bg-amber-50 p-3 text-amber-900">
                <strong>No mailing address for {w.missingAddress.length}:</strong> {names(w.missingAddress)}
              </p>
            )}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>Close</Button>
          <Button onClick={download} disabled={!data?.givers.length}>Download PDF</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
