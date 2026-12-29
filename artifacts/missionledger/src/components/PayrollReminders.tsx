/** Late or nearly due tax deposits and returns, for people who handle payroll. */
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { useEntitlements } from "@/hooks/use-entitlements";
import { api } from "@/lib/payrollApi";

interface Reminder { kind: "DEPOSIT" | "RETURN"; late: boolean; text: string }

export function PayrollReminders({ link = true }: { link?: boolean }) {
  const { financeAccess, enterprise } = useEntitlements();
  const { data } = useQuery({
    queryKey: ["payroll", "reminders"],
    enabled: financeAccess && enterprise,
    queryFn: () => api<Reminder[]>("/api/payroll/taxes/reminders"),
  });
  if (!data?.length) return null;
  const late = data.some((r) => r.late);
  return (
    <div className={`rounded-xl border p-4 text-sm ${late ? "border-destructive text-destructive" : "border-amber-400 bg-amber-50 text-amber-900"}`}>
      <p className="font-semibold">{late ? "Payroll taxes are overdue" : "Payroll taxes coming due"}</p>
      <ul className="mt-1 space-y-0.5">
        {data.map((r) => <li key={r.text}>{r.text}</li>)}
      </ul>
      {link && <Link href="/payroll" className="mt-2 inline-block underline">Open Payroll</Link>}
    </div>
  );
}
