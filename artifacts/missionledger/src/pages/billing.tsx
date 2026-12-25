import { useState, useEffect } from "react";
import { AppLayout } from "@/components/layout/AppLayout";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { CheckCircle2, CreditCard, Zap, Building2, Star, AlertCircle, Gift, SlidersHorizontal } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/hooks/use-auth";

interface Price {
  id: string;
  unit_amount: number;
  currency: string;
  recurring: { interval: string } | null;
}

interface Plan {
  id: string;
  name: string;
  description: string;
  metadata: Record<string, string>;
  prices: Price[];
}

interface CurrentPlan {
  priceId: string;
  /** Same as the plan id in the plan list. */
  productId: string;
  interval: "month" | "year";
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  /** Set while the subscription is in its free trial: when the first charge happens. */
  trialEndsAt: string | null;
}

interface SubscriptionInfo {
  subscriptionStatus: string;
  stripeSubscriptionId: string | null;
  stripeCustomerId: string | null;
  subscription: any;
  currentPlan?: CurrentPlan | null;
  /** When subscribing now would first charge the card. Null means today. */
  firstChargeAt?: string | null;
  isComped?: boolean;
  compedNote?: string | null;
}

const PLAN_ICONS: Record<string, React.ReactNode> = {
  Starter: <Zap className="w-5 h-5" />,
  Professional: <Star className="w-5 h-5" />,
  Enterprise: <Building2 className="w-5 h-5" />,
  Custom: <SlidersHorizontal className="w-5 h-5" />,
};

const STATUS_COLORS: Record<string, string> = {
  TRIAL: "bg-blue-100 text-blue-700 border-blue-200",
  ACTIVE: "bg-emerald-100 text-emerald-700 border-emerald-200",
  INACTIVE: "bg-gray-100 text-gray-600 border-gray-200",
  CANCELLED: "bg-red-100 text-red-700 border-red-200",
  COMPED: "bg-purple-100 text-purple-700 border-purple-200",
};

function formatAmount(amount: number, currency: string, minimumFractionDigits = 0): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: currency.toUpperCase(),
    minimumFractionDigits,
  }).format(amount / 100);
}

const longDate = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });

function authHeaders(): Record<string, string> {
  const token = localStorage.getItem("ml_token");
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export default function BillingPage() {
  const { user } = useAuth();
  const [plans, setPlans] = useState<Plan[]>([]);
  const [subscriptionInfo, setSubscriptionInfo] = useState<SubscriptionInfo | null>(null);
  const [loadingPlans, setLoadingPlans] = useState(true);
  const [loadingSubscription, setLoadingSubscription] = useState(true);
  const [checkingOut, setCheckingOut] = useState<string | null>(null);
  const [openingPortal, setOpeningPortal] = useState(false);
  const [stripeConfigured, setStripeConfigured] = useState(true);
  const [billingInterval, setBillingInterval] = useState<"month" | "year">("month");

  useEffect(() => {
    fetch("/api/stripe/plans", { credentials: "include", headers: authHeaders() })
      .then((r) => r.json())
      .then((json) => {
        const data: Plan[] = json.data || [];
        data.sort((a, b) => {
          const lowestMonthly = (plan: Plan): number => {
            const monthly = plan.prices.filter((p) => p.recurring?.interval === "month");
            if (monthly.length > 0) return Math.min(...monthly.map((p) => p.unit_amount ?? Infinity));
            return plan.prices[0]?.unit_amount ?? Infinity;
          };
          return lowestMonthly(a) - lowestMonthly(b);
        });
        setPlans(data);
        if (data.length === 0) setStripeConfigured(false);
      })
      .catch(() => setStripeConfigured(false))
      .finally(() => setLoadingPlans(false));

    loadSubscription();
  }, []);

  const loadSubscription = () =>
    fetch("/api/stripe/subscription", { credentials: "include", headers: authHeaders() })
      .then((r) => r.json())
      .then((info: SubscriptionInfo) => {
        setSubscriptionInfo(info);
        // Show prices the way they're billed, so the choice in front of them is a change.
        if (info?.currentPlan?.interval) setBillingInterval(info.currentPlan.interval);
        const params = new URLSearchParams(window.location.search);
        if (params.get("success") === "1") {
          window.history.replaceState({}, "", window.location.pathname);
          const firstCharge = info?.currentPlan?.trialEndsAt;
          toast.success(firstCharge ? `You're subscribed. Your first charge is on ${longDate(firstCharge)}.` : "Subscription activated! Welcome aboard.");
          fetch("/api/stripe/notify-subscribed", { method: "POST", credentials: "include", headers: authHeaders() }).catch(() => {});
        }
      })
      .catch(() => {})
      .finally(() => setLoadingSubscription(false));

  const handleCheckout = async (priceId: string) => {
    setCheckingOut(priceId);
    try {
      const res = await fetch("/api/stripe/checkout", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ priceId }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to start checkout");
      window.location.href = json.url;
    } catch (err: any) {
      toast.error(err.message || "Failed to start checkout");
    } finally {
      setCheckingOut(null);
    }
  };

  const handleChangePlan = async (priceId: string, planName: string, cost: string) => {
    // During a trial the change happens here, without Stripe's confirmation page.
    const trialEnd = subscriptionInfo?.currentPlan?.trialEndsAt;
    if (trialEnd && !window.confirm(`Switch to ${planName}? Nothing is charged today. Your first charge will be ${cost} on ${longDate(trialEnd)}.`)) return;
    setCheckingOut(priceId);
    try {
      const res = await fetch("/api/stripe/change-plan", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ priceId }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to open plan changes");
      if (json.changed) {
        await loadSubscription();
        toast.success("Plan changed. Nothing was charged.");
        setCheckingOut(null);
        return;
      }
      window.location.href = json.url;
    } catch (err: any) {
      toast.error(err.message || "Failed to open plan changes");
      setCheckingOut(null);
    }
  };

  const handlePortal = async (action?: "cancel" | "resume") => {
    setOpeningPortal(true);
    try {
      const res = await fetch("/api/stripe/portal", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ action }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to open portal");
      if (json.resumed) {
        await loadSubscription();
        toast.success("Your subscription will continue after the trial.");
        return;
      }
      window.location.href = json.url;
    } catch (err: any) {
      toast.error(err.message || "Failed to open billing portal");
    } finally {
      setOpeningPortal(false);
    }
  };

  const isComped = subscriptionInfo?.isComped ?? false;
  const compedNote = subscriptionInfo?.compedNote ?? null;
  const currentStatus = isComped ? "COMPED" : (subscriptionInfo?.subscriptionStatus || "TRIAL");
  const hasActiveSubscription = currentStatus === "ACTIVE";
  const currentPlan = hasActiveSubscription ? (subscriptionInfo?.currentPlan ?? null) : null;
  const currentPlanName = currentPlan ? plans.find((p) => p.id === currentPlan.productId)?.name : undefined;
  const chargeDate = hasActiveSubscription ? currentPlan?.trialEndsAt ?? null : subscriptionInfo?.firstChargeAt ?? null;
  const periodEnd = currentPlan?.currentPeriodEnd
    ? new Date(currentPlan.currentPeriodEnd).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })
    : null;

  const maxSavingsPct = plans.reduce((max, plan) => {
    const monthly = plan.prices.find(p => p.recurring?.interval === "month");
    const yearly  = plan.prices.find(p => p.recurring?.interval === "year");
    if (monthly && yearly) {
      const pct = Math.round((1 - yearly.unit_amount / (monthly.unit_amount * 12)) * 100);
      return Math.max(max, pct);
    }
    return max;
  }, 0);

  return (
    <AppLayout title="Billing & Subscription">
      {!stripeConfigured && (
        <div className="mb-6 flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-amber-800">
          <AlertCircle className="w-5 h-5 mt-0.5 shrink-0" />
          <div>
            <p className="font-medium">Stripe not connected</p>
            <p className="text-sm mt-1 text-amber-700">
              Subscription billing requires a Stripe account. Connect Stripe to activate subscription plans.
            </p>
          </div>
        </div>
      )}

      {/* Current subscription card */}
      <div className="mb-8">
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <div>
                <CardTitle className="text-lg">Current Subscription</CardTitle>
                <CardDescription className="mt-1">{user?.companyName}</CardDescription>
              </div>
              <Badge
                variant="outline"
                className={`text-sm px-3 py-1 font-semibold ${STATUS_COLORS[currentStatus] || STATUS_COLORS.INACTIVE}`}
              >
                {currentStatus}
              </Badge>
            </div>
          </CardHeader>
          <CardContent>
            {loadingSubscription ? (
              <p className="text-sm text-muted-foreground">Loading subscription details...</p>
            ) : isComped ? (
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-full bg-purple-100 flex items-center justify-center shrink-0">
                  <Gift className="w-4 h-4 text-purple-600" />
                </div>
                <div>
                  <p className="text-sm font-medium">Complimentary access</p>
                  <p className="text-xs text-muted-foreground">
                    {compedNote || "This account has been granted complimentary access by MissionLedger."}
                  </p>
                </div>
              </div>
            ) : hasActiveSubscription ? (
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <CreditCard className="w-5 h-5 text-muted-foreground" />
                  <div>
                    <p className="text-sm font-medium">
                      {currentPlanName && currentPlan
                        ? `${currentPlanName} plan, billed ${currentPlan.interval === "year" ? "annually" : "monthly"}`
                        : "Subscription active"}
                    </p>
                    {currentPlan && periodEnd && (
                      <p className="text-xs text-muted-foreground">
                        {currentPlan.trialEndsAt
                          ? currentPlan.cancelAtPeriodEnd
                            ? `Canceled, so you won't be charged. Access ends on ${longDate(currentPlan.trialEndsAt)}`
                            : `Free trial. Your first charge is on ${longDate(currentPlan.trialEndsAt)}`
                          : currentPlan.cancelAtPeriodEnd ? `Ends on ${periodEnd}` : `Renews on ${periodEnd}`}
                      </p>
                    )}
                    <p className="text-xs text-muted-foreground">
                      {currentPlan?.trialEndsAt
                        ? "Pick a plan below to switch. Switching during the trial doesn't charge you."
                        : "Pick a plan below to switch, or manage your card and invoices in the billing portal."}
                    </p>
                  </div>
                </div>
                {currentPlan?.trialEndsAt ? (
                  <div className="flex flex-wrap justify-end gap-2">
                    <Button variant="outline" onClick={() => handlePortal()} disabled={openingPortal}>
                      Update card
                    </Button>
                    <Button variant="outline" onClick={() => handlePortal(currentPlan.cancelAtPeriodEnd ? "resume" : "cancel")} disabled={openingPortal}>
                      {currentPlan.cancelAtPeriodEnd ? "Keep subscription" : "Cancel subscription"}
                    </Button>
                  </div>
                ) : (
                  <Button variant="outline" onClick={() => handlePortal()} disabled={openingPortal}>
                    {openingPortal ? "Opening..." : "Manage Billing"}
                  </Button>
                )}
              </div>
            ) : currentStatus === "TRIAL" ? (
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-full bg-blue-100 flex items-center justify-center shrink-0">
                  <Zap className="w-4 h-4 text-blue-600" />
                </div>
                <div>
                  <p className="text-sm font-medium">You're on the free trial</p>
                  <p className="text-xs text-muted-foreground">
                    {subscriptionInfo?.firstChargeAt
                      ? `Subscribe any time. Your card won't be charged until ${longDate(subscriptionInfo.firstChargeAt)}.`
                      : "Subscribe to a plan below to unlock full features and continue using MissionLedger."}
                  </p>
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-3 text-muted-foreground text-sm">
                <AlertCircle className="w-4 h-4" />
                <span>No active subscription. Choose a plan below to get started.</span>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Plans */}
      {!isComped && (
        <div>
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-6">
            <h2 className="text-lg font-semibold">Subscription Plans</h2>

            {/* Monthly / Annual toggle */}
            <div className="flex items-center gap-1 bg-muted rounded-lg p-1 self-start sm:self-auto">
              <button
                onClick={() => setBillingInterval("month")}
                className={`px-4 py-1.5 rounded-md text-sm font-medium transition-colors ${
                  billingInterval === "month"
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Monthly
              </button>
              <button
                onClick={() => setBillingInterval("year")}
                className={`px-4 py-1.5 rounded-md text-sm font-medium transition-colors flex items-center gap-1.5 ${
                  billingInterval === "year"
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Annual
                {maxSavingsPct > 0 && (
                  <span className="bg-emerald-100 text-emerald-700 text-xs font-semibold px-1.5 py-0.5 rounded-full">
                    Save up to {maxSavingsPct}%
                  </span>
                )}
              </button>
            </div>
          </div>

          {loadingPlans ? (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              {[1, 2, 3].map((i) => (
                <Card key={i} className="animate-pulse">
                  <CardHeader><div className="h-5 bg-muted rounded w-24 mb-2" /><div className="h-4 bg-muted rounded w-32" /></CardHeader>
                  <CardContent><div className="h-8 bg-muted rounded w-20 mb-4" /><div className="space-y-2">{[1,2,3].map(j => <div key={j} className="h-3 bg-muted rounded" />)}</div></CardContent>
                </Card>
              ))}
            </div>
          ) : plans.length === 0 ? (
            <Card>
              <CardContent className="py-12 text-center">
                <CreditCard className="w-12 h-12 mx-auto text-muted-foreground/30 mb-3" />
                <p className="text-muted-foreground">No subscription plans available yet.</p>
                {!stripeConfigured && (
                  <p className="text-sm text-muted-foreground mt-1">Connect Stripe to set up billing plans.</p>
                )}
              </CardContent>
            </Card>
          ) : (
            <div className={`grid grid-cols-1 md:grid-cols-2 gap-6 ${plans.length >= 4 ? "xl:grid-cols-4" : "xl:grid-cols-3"}`}>
              {plans.map((plan) => {
                const monthlyPrice = plan.prices.find(p => p.recurring?.interval === "month");
                const yearlyPrice  = plan.prices.find(p => p.recurring?.interval === "year");
                const activePrice  = billingInterval === "year" ? (yearlyPrice || monthlyPrice) : (monthlyPrice || yearlyPrice);
                const isPopular    = plan.metadata?.featured === "true" || plan.name === "Professional";
                const isYourPlan   = !!currentPlan && currentPlan.productId === plan.id;
                const isCurrentPrice = !!currentPlan && !!activePrice && currentPlan.priceId === activePrice.id;

                const features: string[] = plan.metadata?.features
                  ? plan.metadata.features.split("|")
                  : [];

                const annualSavingsPct = (monthlyPrice && yearlyPrice)
                  ? Math.round((1 - yearlyPrice.unit_amount / (monthlyPrice.unit_amount * 12)) * 100)
                  : 0;

                const perMonthEquivalent = (yearlyPrice && billingInterval === "year")
                  ? yearlyPrice.unit_amount / 12
                  : null;

                return (
                  <Card
                    key={plan.id}
                    className={`relative shadow-sm transition-all hover:shadow-md flex flex-col ${
                      isPopular ? "border-primary ring-1 ring-primary/20" : ""
                    }`}
                  >
                    {isYourPlan ? (
                      <div className="absolute -top-3 left-1/2 -translate-x-1/2">
                        <span className="bg-emerald-600 text-white text-xs font-semibold px-3 py-1 rounded-full">
                          Your plan
                        </span>
                      </div>
                    ) : isPopular && (
                      <div className="absolute -top-3 left-1/2 -translate-x-1/2">
                        <span className="bg-primary text-primary-foreground text-xs font-semibold px-3 py-1 rounded-full">
                          Most Popular
                        </span>
                      </div>
                    )}
                    <CardHeader>
                      <div className="flex items-center gap-2 mb-1">
                        <div className="w-8 h-8 rounded-lg bg-primary/10 flex items-center justify-center text-primary">
                          {PLAN_ICONS[plan.name] || <CreditCard className="w-4 h-4" />}
                        </div>
                        <CardTitle className="text-base">{plan.name}</CardTitle>
                      </div>
                      {plan.description && (
                        <CardDescription className="text-xs">{plan.description}</CardDescription>
                      )}
                    </CardHeader>

                    <CardContent className="space-y-4 flex flex-col flex-1">
                      {/* Pricing display */}
                      {activePrice && (
                        <div>
                          {billingInterval === "year" && perMonthEquivalent ? (
                            <>
                              <div className="flex items-baseline gap-1">
                                <span className="text-3xl font-bold">
                                  {formatAmount(Math.round(perMonthEquivalent), activePrice.currency)}
                                </span>
                                <span className="text-muted-foreground text-sm">/mo</span>
                              </div>
                              <p className="text-xs text-muted-foreground mt-0.5">
                                Billed {formatAmount(activePrice.unit_amount, activePrice.currency)} annually
                              </p>
                              {annualSavingsPct > 0 && (
                                <span className="inline-flex mt-1.5 items-center gap-1 bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-medium px-2 py-0.5 rounded-full">
                                  Save {annualSavingsPct}% vs monthly
                                </span>
                              )}
                            </>
                          ) : (
                            <div className="flex items-baseline gap-1">
                              <span className="text-3xl font-bold">
                                {formatAmount(activePrice.unit_amount, activePrice.currency)}
                              </span>
                              <span className="text-muted-foreground text-sm">/mo</span>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Features */}
                      {features.length > 0 && (
                        <ul className="space-y-2 flex-1">
                          {features.map((feat, idx) => (
                            <li key={idx} className="flex items-start gap-2 text-sm">
                              <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
                              <span>{feat.trim()}</span>
                            </li>
                          ))}
                        </ul>
                      )}

                      {/* CTA */}
                      <div className="pt-2">
                        {activePrice && (
                          <Button
                            className="w-full"
                            variant={isPopular ? "default" : "outline"}
                            disabled={!!checkingOut || isCurrentPrice}
                            onClick={() => (hasActiveSubscription
                              ? handleChangePlan(activePrice.id, plan.name, `${formatAmount(activePrice.unit_amount, activePrice.currency)} a ${billingInterval}`)
                              : handleCheckout(activePrice.id))}
                          >
                            {checkingOut === activePrice.id
                              ? "Redirecting…"
                              : isCurrentPrice
                              ? "Current plan"
                              : hasActiveSubscription && isYourPlan
                              ? `Switch to ${billingInterval === "year" ? "annual" : "monthly"} billing`
                              : hasActiveSubscription && currentPlan
                              ? `Switch to ${plan.name}`
                              : hasActiveSubscription
                              ? "Change plan"
                              : billingInterval === "year"
                              ? "Subscribe Annually"
                              : "Subscribe Monthly"}
                          </Button>
                        )}
                        {/* Say when the money moves, before they click. */}
                        {activePrice && subscriptionInfo && !isCurrentPrice && (chargeDate || !hasActiveSubscription) && (
                          <p className="mt-2 text-center text-xs text-muted-foreground">
                            {chargeDate ? `No charge until ${longDate(chargeDate)}` : `${formatAmount(activePrice.unit_amount, activePrice.currency)} charged today`}
                          </p>
                        )}
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      )}
    </AppLayout>
  );
}
