import { cn } from "@/lib/utils";
import type { Plan } from "./data";

export type BillingInterval = "month" | "year";

const money = (amount: number) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
  }).format(amount);

export function IntervalToggle({
  value,
  onChange,
}: {
  value: BillingInterval;
  onChange: (value: BillingInterval) => void;
}) {
  const options: { id: BillingInterval; label: string }[] = [
    { id: "month", label: "Monthly" },
    { id: "year", label: "Annual" },
  ];
  return (
    <div className="mb-10 flex justify-center">
      <div className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/50 p-1">
        {options.map((o) => (
          <button
            key={o.id}
            type="button"
            aria-pressed={value === o.id}
            onClick={() => onChange(o.id)}
            className={cn(
              "flex items-center gap-2 rounded-full px-5 py-2 text-sm font-medium transition-colors",
              value === o.id
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {o.label}
            {o.id === "year" && (
              <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary">
                Save about 20%
              </span>
            )}
          </button>
        ))}
      </div>
    </div>
  );
}

export function PlanPrice({
  plan,
  interval,
  className,
}: {
  plan: Plan;
  interval: BillingInterval;
  className?: string;
}) {
  const perMonth = interval === "year" ? plan.annual / 12 : plan.monthly;
  return (
    <div className={className}>
      <p className="text-4xl font-extrabold tracking-tight text-foreground">
        {money(perMonth)}
        <span className="text-base font-normal text-muted-foreground">/mo</span>
      </p>
      <p className="mt-1 h-5 text-xs text-muted-foreground">
        {interval === "year" ? `Billed ${money(plan.annual)} a year` : "Billed monthly"}
      </p>
    </div>
  );
}
