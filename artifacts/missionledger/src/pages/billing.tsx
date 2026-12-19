import { useState, useEffect } from "react";
import { AppLayout } from "@/components/layout/AppLayout";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { CheckCircle2, CreditCard, Zap, Building2, Star, AlertCircle, Gift, SlidersHorizontal } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/hooks/use-auth";
import { Link } from "wouter";
import { CUSTOM_PLAN, FOUNDING, introDisclosure, isPlanKey, type PlanKey } from "@workspace/pricing";

interface Price {
  id: string;
  unit_amount: number;
  founding_amount: number;
  currency: string;
  recurring: { interval: string } | null;
}

interface Plan {
  id: string;
  key: PlanKey;
  name: string;
  description: string;
  metadata: Record<string, string>;
  prices: Price[];
}

interface CurrentPlan {
  name: string | null;
  /** What this subscription is actually billed, which can differ from today's list price. */
  unitAmount: number | null;
  priceId: string;
  /** Same as the plan id in the plan list. */
  productId: string;
  interval: "month" | "year";
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
}

interface FoundingMembership {
  memberNumber: number;
  status: "ACTIVE" | "PAST_DUE" | "CANCELLED" | "REFUNDED" | "COMPLETED";
  plan: PlanKey;
  interval: "month" | "year";
  discountActive: boolean;
  discountEndsAt: string | null;
  standardPriceCents: number;
  foundingPriceCents: number;
  nextRenewalAt: string | null;
  nextAmountCents: number | null;
  totalSavingsCents: number;
}

interface SubscriptionInfo {
  founding?: FoundingMembership | null;
  foundingOffer?: { open: boolean; eligible: boolean; remaining: number | null; reason: string | null } | null;
  subscriptionStatus: string;
  stripeSubscriptionId: string | null;
  stripeCustomerId: string | null;
  subscription: any;
  currentPlan?: CurrentPlan | null;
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

const longDate = (value: string | null) =>
  value ? new Date(value).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }) : null;

/** What a founding member pays now and what comes next. */
function FoundingDetails({ founding }: { founding: FoundingMembership }) {
  const per = founding.interval === "year" ? "/yr" : "/mo";
  const money = (cents: number) => formatAmount(cents, "usd", 2);
  const rows: [string, string][] = [
    ["Plan", `${founding.plan.charAt(0).toUpperCase()}${founding.plan.slice(1)}, billed ${founding.interval === "year" ? "annually" : "monthly"}`],
    ["Standard price", `${money(founding.standardPriceCents)}${per}`],
    ["Founding discount", founding.discountActive
      ? `${money(founding.standardPriceCents - founding.foundingPriceCents)} off (you pay ${money(founding.foundingPriceCents)}${per})`
      : "Ended"],
    ["Next charge", founding.nextAmountCents === null ? "Nothing scheduled or not available" : money(founding.nextAmountCents)],
    ["Founding price ends", longDate(founding.discountEndsAt) ?? "—"],
    ["Next renewal", longDate(founding.nextRenewalAt) ?? "Not renewing"],
    ["Standard renewal price", `${money(founding.standardPriceCents)}${per}`],
    ["Total saved so far", money(founding.totalSavingsCents)],
  ];
  return (
    <Card className="mb-8 border-primary/30">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-lg">Founding membership</CardTitle>
          <Badge className="gap-1 text-sm">
            <Star className="h-3.5 w-3.5" /> Founding Member #{founding.memberNumber}
          </Badge>
        </div>
        {founding.status === "PAST_DUE" && (
          <CardDescription className="text-red-700">Your last payment didn't go through. Please update your card in Manage Billing.</CardDescription>
        )}
        {founding.status === "CANCELLED" && (
          <CardDescription>This membership was cancelled. The founding discount doesn't restart if you subscribe again.</CardDescription>
        )}
      </CardHeader>
      <CardContent>
        <dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
          {rows.map(([label, value]) => (
            <div key={label} className="flex justify-between gap-4 border-b border-border/60 pb-2 text-sm">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="text-right font-medium">{value}</dd>
            </div>
          ))}
        </dl>
        {founding.discountActive && (
          <p className="mt-4 text-sm text-muted-foreground">
            Want a different plan or billing interval during your first year? Use the Help button so we can keep your founding terms.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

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

  const loadSubscription = () =>
    fetch("/api/stripe/subscription", { credentials: "include", headers: authHeaders() })
      .then((r) => r.json())
      .then((info) => {
        setSubscriptionInfo(info);
        // Show prices the way they're billed, so the choice in front of them is a change.
        if (info?.currentPlan?.interval) setBillingInterval(info.currentPlan.interval);
      });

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

    const params = new URLSearchParams(window.location.search);
    const sessionId = params.get("session_id");
    const paid = params.get("success") === "1";
    const cancelled = params.get("cancelled") === "1";
    if (paid || cancelled) window.history.replaceState({}, "", window.location.pathname);

    const post = (path: string, body: unknown) =>
      fetch(path, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify(body),
      }).then((r) => (r.ok ? r.json() : null));

    // Settle the payment page we just came back from before reading the subscription.
    const settled =
      paid && sessionId
        ? post("/api/stripe/checkout/confirm", { sessionId }).then((result) => {
            if (result?.paid) toast.success("Subscription activated! Welcome aboard.");
            else toast.info("We're still confirming your payment. This page will update shortly.");
          })
        : cancelled
          ? post("/api/stripe/checkout/cancel", {})
          : Promise.resolve();

    settled
      .catch(() => {})
      .then(loadSubscription)
      .catch(() => {})
      .finally(() => setLoadingSubscription(false));
  }, []);

  const handleCheckout = async (plan: PlanKey, founding: boolean) => {
    setCheckingOut(plan);
    try {
      const res = await fetch("/api/stripe/checkout", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ plan, interval: billingInterval, founding }),
      });
      const json = await res.json();
      if (!res.ok) {
        // The offer changed under them: show what is true now before they try again.
        if (json.code === "FOUNDING_UNAVAILABLE") loadSubscription().catch(() => {});
        throw new Error(json.error || "Failed to start checkout");
      }
      window.location.href = json.url;
    } catch (err: any) {
      toast.error(err.message || "Failed to start checkout");
    } finally {
      setCheckingOut(null);
    }
  };

  const handleChangePlan = async (plan: PlanKey) => {
    setCheckingOut(plan);
    try {
      const res = await fetch("/api/stripe/change-plan", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ plan, interval: billingInterval }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to open plan changes");
      window.location.href = json.url;
    } catch (err: any) {
      toast.error(err.message || "Failed to open plan changes");
      setCheckingOut(null);
    }
  };

  const handlePortal = async () => {
    setOpeningPortal(true);
    try {
      const res = await fetch("/api/stripe/portal", {
        method: "POST",
        credentials: "include",
        headers: authHeaders(),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to open portal");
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
  const currentPlanName = currentPlan
    ? currentPlan.name ?? plans.find((p) => p.id === currentPlan.productId)?.name
    : undefined;
  const founding = subscriptionInfo?.founding ?? null;
  const offer = subscriptionInfo?.foundingOffer ?? null;
  const offerFounding = !hasActiveSubscription && !!offer?.open && offer.eligible;
  const lockedByFounding = !!founding?.discountActive;
  const periodEnd = currentPlan?.currentPeriodEnd
    ? new Date(currentPlan.currentPeriodEnd).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })
    : null;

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
            ) : hasActiveSubscription || founding?.status === "PAST_DUE" ? (
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <CreditCard className="w-5 h-5 text-muted-foreground" />
                  <div>
                    <p className="text-sm font-medium">
                      {currentPlanName && currentPlan
                        ? `${currentPlanName} plan, billed ${currentPlan.interval === "year" ? "annually" : "monthly"}${
                            currentPlan.unitAmount != null && !lockedByFounding
                              ? ` at ${formatAmount(currentPlan.unitAmount, "usd", 2)} per ${currentPlan.interval}`
                              : ""
                          }`
                        : "Subscription active"}
                    </p>
                    {currentPlan && periodEnd && (
                      <p className="text-xs text-muted-foreground">
                        {currentPlan.cancelAtPeriodEnd ? `Ends on ${periodEnd}` : `Renews on ${periodEnd}`}
                      </p>
                    )}
                    <p className="text-xs text-muted-foreground">
                      Pick a plan below to switch, or manage your card and invoices in the billing portal.
                    </p>
                  </div>
                </div>
                <Button variant="outline" onClick={handlePortal} disabled={openingPortal}>
                  {openingPortal ? "Opening..." : "Manage Billing"}
                </Button>
              </div>
            ) : currentStatus === "TRIAL" ? (
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-full bg-blue-100 flex items-center justify-center shrink-0">
                  <Zap className="w-4 h-4 text-blue-600" />
                </div>
                <div>
                  <p className="text-sm font-medium">You're on the free trial</p>
                  <p className="text-xs text-muted-foreground">
                    Subscribe to a plan below to unlock full features and continue using MissionLedger.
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

      {founding && <FoundingDetails founding={founding} />}

      {offerFounding && (
        <div className="mb-6 rounded-lg border border-primary/30 bg-primary/5 p-4 text-sm">
          <p className="font-semibold">You qualify for {FOUNDING.name} pricing.</p>
          <p className="mt-1 text-muted-foreground">
            {offer?.remaining ? `${offer.remaining} of ${FOUNDING.capacity} places left. ` : ""}
            Your place is confirmed when your first payment succeeds.
          </p>
        </div>
      )}
      {!hasActiveSubscription && offer?.open && !offer.eligible && offer.reason && (
        <p className="mb-6 rounded-lg border border-border bg-muted/40 p-4 text-sm text-muted-foreground">
          {offer.reason} Standard pricing is shown below.
        </p>
      )}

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
                <span className="bg-emerald-100 text-emerald-700 text-xs font-semibold px-1.5 py-0.5 rounded-full">
                  2 months free
                </span>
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
            <div className={`grid grid-cols-1 md:grid-cols-2 gap-6 $xl:grid-cols-4`}>
              {plans.map((plan) => {
                const monthlyPrice = plan.prices.find(p => p.recurring?.interval === "month");
                const yearlyPrice  = plan.prices.find(p => p.recurring?.interval === "year");
                const activePrice  = billingInterval === "year" ? (yearlyPrice || monthlyPrice) : (monthlyPrice || yearlyPrice);
                const isPopular    = plan.metadata?.featured === "true" || plan.name === "Professional";
                const isYourPlan   = !!currentPlan && currentPlan.productId === plan.id;
                // Same plan and interval, even at an older price: nothing to switch to.
                const isCurrentPrice = isYourPlan && currentPlan?.interval === billingInterval;
                const showFounding = offerFounding && isPlanKey(plan.key);
                const shownAmount = !activePrice ? 0
                  : isCurrentPrice && lockedByFounding && founding ? founding.foundingPriceCents
                  : isCurrentPrice && currentPlan?.unitAmount != null ? currentPlan.unitAmount
                  : showFounding ? activePrice.founding_amount
                  : activePrice.unit_amount;

                const features: string[] = plan.metadata?.features
                  ? plan.metadata.features.split("|")
                  : [];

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
                          <div className="flex flex-wrap items-baseline gap-x-2">
                            <span className="text-3xl font-bold">{formatAmount(shownAmount, activePrice.currency)}</span>
                            <span className="text-muted-foreground text-sm">{billingInterval === "year" ? "/yr" : "/mo"}</span>
                            {showFounding && (
                              <s className="text-base text-muted-foreground">
                                <span className="sr-only">standard price </span>
                                {formatAmount(activePrice.unit_amount, activePrice.currency)}
                              </s>
                            )}
                          </div>
                          {isCurrentPrice && <p className="text-xs text-muted-foreground mt-0.5">What you pay today</p>}
                          {showFounding && (
                            <p className="text-xs text-muted-foreground mt-1">{introDisclosure(plan.key, billingInterval)}</p>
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
                            disabled={!!checkingOut || isCurrentPrice || lockedByFounding}
                            onClick={() => (hasActiveSubscription ? handleChangePlan(plan.key) : handleCheckout(plan.key, showFounding))}
                          >
                            {checkingOut === plan.key
                              ? "Redirecting…"
                              : isCurrentPrice
                              ? "Current plan"
                              : lockedByFounding
                              ? "Contact support to change"
                              : showFounding
                              ? "Claim founding price"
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
                      </div>
                    </CardContent>
                  </Card>
                );
              })}

              <Card className="flex flex-col shadow-sm">
                <CardHeader>
                  <div className="flex items-center gap-2 mb-1">
                    <div className="w-8 h-8 rounded-lg bg-primary/10 flex items-center justify-center text-primary">
                      {PLAN_ICONS.Custom}
                    </div>
                    <CardTitle className="text-base">{CUSTOM_PLAN.name}</CardTitle>
                  </div>
                  <CardDescription className="text-xs">{CUSTOM_PLAN.blurb}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4 flex flex-col flex-1">
                  <p className="text-2xl font-bold">Let's talk</p>
                  <ul className="space-y-2 flex-1">
                    {CUSTOM_PLAN.features.map((feat) => (
                      <li key={feat} className="flex items-start gap-2 text-sm">
                        <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
                        <span>{feat}</span>
                      </li>
                    ))}
                  </ul>
                  <Link href="/demo?interest=custom">
                    <Button variant="outline" className="w-full">Contact sales</Button>
                  </Link>
                </CardContent>
              </Card>
            </div>
          )}
        </div>
      )}
    </AppLayout>
  );
}
