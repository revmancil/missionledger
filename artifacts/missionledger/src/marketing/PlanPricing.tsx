import { FOUNDING, formatUsd, type BillingInterval, type PlanKey, PLANS as PRICES } from "@workspace/pricing";
import { cn } from "@/lib/utils";

export type { BillingInterval };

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
                2 months free
              </span>
            )}
          </button>
        ))}
      </div>
    </div>
  );
}

/** A plan's price. With founding set, the standard price is shown beside the introductory one. */
export function PlanPrice({
  planKey,
  interval,
  founding = false,
  className,
}: {
  planKey: PlanKey | null;
  interval: BillingInterval;
  founding?: boolean;
  className?: string;
}) {
  if (!planKey) {
    return (
      <div className={className}>
        <p className="text-3xl font-extrabold tracking-tight text-foreground">Let's talk</p>
        <p className="mt-1 text-xs text-muted-foreground">Priced for your organization</p>
      </div>
    );
  }
  const plan = PRICES[planKey];
  const per = interval === "year" ? "/yr" : "/mo";
  const standard = plan.standard[interval];
  const price = founding ? plan.founding[interval] : standard;
  return (
    <div className={className}>
      <p className="flex flex-wrap items-baseline gap-x-2 text-4xl font-extrabold tracking-tight text-foreground">
        {formatUsd(price)}
        <span className="text-base font-normal text-muted-foreground">{per}</span>
        {founding && (
          <s className="text-lg font-medium text-muted-foreground">
            <span className="sr-only">standard price </span>
            {formatUsd(standard)}
          </s>
        )}
      </p>
      <p className="mt-1 min-h-5 text-xs text-muted-foreground">
        {founding
          ? interval === "year"
            ? `Founding price for year one, then ${formatUsd(standard)}/yr`
            : `Founding price for ${FOUNDING.introMonths} months, then ${formatUsd(standard)}/mo`
          : interval === "year"
            ? `${formatUsd(standard)} billed once a year`
            : "Billed monthly"}
      </p>
    </div>
  );
}
