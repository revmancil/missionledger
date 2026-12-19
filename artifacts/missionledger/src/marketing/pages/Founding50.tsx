/**
 * The Founding 50 campaign page. Everything about money comes from the shared price list,
 * and the number of places comes from the server or isn't shown.
 */
import * as React from "react";
import { Link, useSearch } from "wouter";
import { ArrowRight, Check, Church, Building2, HeartHandshake, Link2, Sparkles } from "lucide-react";
import {
  CUSTOM_PLAN, FOUNDING, FOUNDING_TERMS, PLANS, PLAN_KEYS, TRIAL_DAYS,
  firstYearSavingsCents, formatUsd, introDisclosure, type BillingInterval,
} from "@workspace/pricing";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useAuth } from "@/hooks/use-auth";
import {
  Accordion, AccordionContent, AccordionItem, AccordionTrigger,
} from "@/components/ui/accordion";
import { Container, Pill, Section, SectionHeading } from "../ui";
import { IntervalToggle, PlanPrice } from "../PlanPricing";
import { PLAN_MATRIX, PLANS as PLAN_CARDS } from "../data";
import { useFounding } from "../useFounding";
import { Cell } from "./Pricing";

const SEGMENTS = [
  {
    id: "churches",
    icon: Church,
    label: "Churches",
    line: "Simplify tithes, offerings, building funds, designated giving, and church financial reporting.",
    how: "Each fund and designation is tracked separately, with giving statements for your members.",
  },
  {
    id: "nonprofits",
    icon: Building2,
    label: "Nonprofits",
    line: "Know where every donated dollar went with restricted fund tracking, grant accounting, and board-ready financial reports.",
    how: "Grants are recorded as income against restricted funds, and board reports come from the same ledger.",
  },
  {
    id: "associations",
    icon: HeartHandshake,
    label: "Associations",
    line: "Streamline membership dues, scholarships, fundraising, chapter finances, and treasurer transitions.",
    how: "Dues have their own accounts, scholarships and chapters are tracked as funds, and admin access can be handed to the next treasurer.",
  },
] as const;

const FAQ = [
  {
    q: "Who is eligible?",
    a: `The first ${FOUNDING.capacity} organizations to complete a first paid subscription, across Starter, Professional and Enterprise combined. One per organization.`,
  },
  {
    q: "Does starting a free trial hold my place?",
    a: `No. The ${TRIAL_DAYS}-day trial needs no card and doesn't reserve a place. A place is taken when your first payment succeeds.`,
  },
  {
    q: "When does the founding price start and end?",
    a: `It starts with your first payment. Monthly subscribers get it for ${FOUNDING.introMonths} months; annual subscribers get it on their first annual bill. We email reminders 60, 30 and 7 days before it ends.`,
  },
  {
    q: "What do I pay after the first year?",
    a: "The standard price for your plan, shown next to every founding price on this page. It renews until you cancel.",
  },
  {
    q: "Can I change plans during the first year?",
    a: "Yes, through our support team, so your founding terms are handled correctly.",
  },
  {
    q: "Can I cancel?",
    a: "Yes, from the Billing page. A cancelled founding discount can't be restarted by subscribing again.",
  },
  {
    q: "I already pay for MissionLedger. Does this change my price?",
    a: "No. Your current price stays as it is. The program is for first paid subscriptions.",
  },
];

export default function Founding50() {
  const [interval, setInterval] = React.useState<BillingInterval>("month");
  const founding = useFounding();
  const { isAuthenticated } = useAuth();
  const search = useSearch();
  const chosen = new URLSearchParams(search).get("for");
  const segment = SEGMENTS.find((s) => s.id === chosen) ?? null;
  const [copied, setCopied] = React.useState(false);

  React.useEffect(() => {
    const before = document.title;
    document.title = `${FOUNDING.name} | MissionLedger`;
    return () => { document.title = before; };
  }, []);

  // Anyone can read the terms; prices are only offered as claimable while the program is open.
  const offer = !founding.ended;
  const claimable = founding.open && !!founding.data?.remaining;
  const claimHref = isAuthenticated ? "/billing" : "/register";

  const claimButton = (className?: string) =>
    founding.ended ? (
      <Link href="/pricing">
        <Button size="lg" className={cn("h-12 gap-2 px-7", className)}>See standard pricing <ArrowRight className="h-4 w-4" /></Button>
      </Link>
    ) : (
      <Link href={claimHref}>
        <Button size="lg" className={cn("h-12 gap-2 px-7", className)}>
          {claimable ? "Claim Founding Pricing" : "Start free trial"} <ArrowRight className="h-4 w-4" />
        </Button>
      </Link>
    );

  const availabilityLine = founding.loading ? "Checking availability…"
    : !founding.data ? "Current availability can't be shown right now. Please check back shortly."
    : founding.data.status === "ACTIVE"
      ? founding.data.remaining
        ? `${founding.data.remaining} of ${founding.data.capacity} founding memberships available`
        : "The remaining places are being claimed right now. One may free up shortly."
    : founding.ended ? `The ${FOUNDING.name} has closed. Standard pricing applies.`
    : founding.data.status === "PAUSED" ? "Enrollment is paused at the moment. Please check back soon."
    : "Enrollment isn't open yet. Start a free trial now and check back soon.";

  const share = async () => {
    const url = new URL(window.location.href);
    url.search = new URLSearchParams({
      ...(segment ? { for: segment.id } : {}),
      utm_source: "share", utm_medium: "referral", utm_campaign: FOUNDING.campaignId,
    }).toString();
    try {
      await navigator.clipboard.writeText(url.toString());
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      window.prompt("Copy this link", url.toString());
    }
  };

  return (
    <>
      <section className="relative overflow-hidden pt-16 pb-12">
        <div className="pointer-events-none absolute inset-0 -z-10 ml-glow" />
        <Container>
          <div className="mx-auto max-w-3xl text-center">
            <Pill className="border-primary/20 bg-primary/10 text-primary">
              <Sparkles className="mr-1.5 h-3.5 w-3.5" aria-hidden />
              {founding.ended ? `${FOUNDING.name}: closed` : FOUNDING.name}
            </Pill>
            <h1 className="mt-5 text-4xl font-extrabold tracking-tight text-foreground sm:text-5xl">
              Empower Your Mission. Simplify Your Finances.
            </h1>
            <p className="mt-5 text-lg leading-relaxed text-muted-foreground">
              Join MissionLedger's first 50 organizations and receive exclusive introductory pricing for your first year.
            </p>
            {segment && <p className="mt-4 text-base font-medium text-foreground">{segment.line}</p>}
            <p className="mt-6 text-sm font-semibold text-foreground" role="status" aria-live="polite">
              {availabilityLine}
            </p>
            <div className="mt-6 flex flex-col items-center justify-center gap-3 sm:flex-row">
              {claimButton()}
              <Link href="/demo?interest=founding50">
                <Button size="lg" variant="outline" className="h-12 px-7">Book a Demo</Button>
              </Link>
            </div>
            <p className="mt-4 text-sm text-muted-foreground">
              {TRIAL_DAYS}-day free trial. No credit card required to begin.
            </p>
          </div>
        </Container>
      </section>

      <Section className="pt-6">
        <SectionHeading
          eyebrow={offer ? "Founding pricing" : "Pricing"}
          title={offer ? "Your first year, at a founding rate" : "Standard pricing"}
          subtitle={offer ? "The standard price is shown beside each founding price." : "Founding pricing is no longer available."}
        />
        <IntervalToggle value={interval} onChange={setInterval} />
        <div className="grid items-stretch gap-6 sm:grid-cols-2 xl:grid-cols-4">
          {PLAN_KEYS.map((key) => {
            const plan = PLANS[key];
            return (
              <div
                key={key}
                className={cn(
                  "relative flex flex-col rounded-2xl border bg-card p-6 shadow-sm",
                  plan.popular ? "border-primary ring-2 ring-primary/25" : "border-border",
                )}
              >
                {plan.popular && (
                  <span className="absolute -top-3 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full bg-primary px-3.5 py-1 text-xs font-semibold text-primary-foreground shadow">
                    Most popular
                  </span>
                )}
                <h3 className="text-xl font-bold text-foreground">{plan.name}</h3>
                <p className="mt-1 text-sm text-muted-foreground">{plan.blurb}</p>
                <PlanPrice planKey={key} interval={interval} founding={offer} className="mt-5" />
                {offer && (
                  <p className="mt-3 inline-flex self-start rounded-full bg-accent/10 px-2.5 py-1 text-xs font-semibold text-foreground">
                    Save {formatUsd(firstYearSavingsCents(key, interval))} in your first year
                  </p>
                )}
                <ul className="mt-5 flex-1 space-y-2.5 border-t border-border pt-5">
                  {plan.features.map((f) => (
                    <li key={f} className="flex items-start gap-2 text-sm text-muted-foreground">
                      <Check className="mt-0.5 h-4 w-4 flex-shrink-0 text-primary" aria-hidden />
                      {f}
                    </li>
                  ))}
                </ul>
                {offer && <p className="mt-4 text-xs text-muted-foreground">{introDisclosure(key, interval)}</p>}
              </div>
            );
          })}
          <div className="flex flex-col rounded-2xl border border-border bg-card p-6 shadow-sm">
            <h3 className="text-xl font-bold text-foreground">{CUSTOM_PLAN.name}</h3>
            <p className="mt-1 text-sm text-muted-foreground">{CUSTOM_PLAN.blurb}</p>
            <PlanPrice planKey={null} interval={interval} className="mt-5" />
            <p className="mt-3 text-xs text-muted-foreground">Negotiated separately; not part of founding pricing.</p>
            <ul className="mt-5 flex-1 space-y-2.5 border-t border-border pt-5">
              {CUSTOM_PLAN.features.map((f) => (
                <li key={f} className="flex items-start gap-2 text-sm text-muted-foreground">
                  <Check className="mt-0.5 h-4 w-4 flex-shrink-0 text-primary" aria-hidden />
                  {f}
                </li>
              ))}
            </ul>
            <Link href="/demo?interest=custom">
              <Button variant="outline" className="mt-5 h-11 w-full">Contact sales</Button>
            </Link>
          </div>
        </div>
        <div className="mt-8 flex justify-center">{claimButton()}</div>
      </Section>

      <Section className="bg-card">
        <SectionHeading eyebrow="Built for your organization" title="Churches, nonprofits and associations" />
        <div className="grid gap-6 md:grid-cols-3">
          {SEGMENTS.map((s) => (
            <div
              key={s.id}
              className={cn(
                "rounded-2xl border bg-background p-7 shadow-sm",
                segment?.id === s.id ? "border-primary ring-2 ring-primary/25" : "border-border",
              )}
            >
              <s.icon className="h-7 w-7 text-primary" aria-hidden />
              <h3 className="mt-4 text-lg font-bold text-foreground">{s.label}</h3>
              <p className="mt-2 text-sm font-medium leading-relaxed text-foreground">{s.line}</p>
              <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{s.how}</p>
              <Link href={`${FOUNDING.path}?for=${s.id}`} className="mt-4 inline-block text-sm font-semibold text-primary hover:underline">
                Highlight for {s.label.toLowerCase()}
              </Link>
            </div>
          ))}
        </div>
        <div className="mt-8 flex justify-center">
          <Button variant="outline" onClick={share} className="gap-2">
            <Link2 className="h-4 w-4" aria-hidden />
            {copied ? "Link copied" : "Copy a link to share"}
          </Button>
        </div>
      </Section>

      <Section>
        <SectionHeading eyebrow="Compare" title="What each plan includes" />
        <div className="relative overflow-x-auto rounded-2xl border border-border bg-background" tabIndex={0} role="region" aria-label="Plan comparison">
          <table className="w-full min-w-[42rem] border-collapse text-left">
            <thead>
              <tr className="border-b border-border bg-muted/40">
                <th scope="col" className="p-4 text-sm font-semibold text-foreground">Capability</th>
                {PLAN_CARDS.map((p) => (
                  <th key={p.name} scope="col" className="p-4 text-center text-sm font-semibold text-foreground">{p.name}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {PLAN_MATRIX.map((row) => (
                <tr key={row.label} className="border-b border-border/60 last:border-0">
                  <th scope="row" className="p-4 text-sm font-medium text-foreground">{row.label}</th>
                  {row.values.map((v, i) => (
                    <td key={i} className="p-4 text-center">
                      <Cell value={v} />
                      {typeof v === "boolean" && <span className="sr-only">{v ? "Included" : "Not included"}</span>}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      <Section id="faq" className="bg-card">
        <SectionHeading eyebrow="Questions" title="Before you claim your place" />
        <div className="mx-auto max-w-3xl">
          <Accordion type="single" collapsible className="w-full">
            {FAQ.map((item, i) => (
              <AccordionItem key={item.q} value={`q${i}`}>
                <AccordionTrigger className="text-left text-base font-medium">{item.q}</AccordionTrigger>
                <AccordionContent className="leading-relaxed text-muted-foreground">{item.a}</AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        </div>
      </Section>

      <Section>
        <div className="mx-auto max-w-3xl">
          <h2 className="text-lg font-bold text-foreground">Promotional terms and renewal</h2>
          <ul className="mt-4 list-disc space-y-2 pl-5 text-sm leading-relaxed text-muted-foreground">
            {FOUNDING_TERMS.map((t) => <li key={t}>{t}</li>)}
          </ul>
        </div>
      </Section>
    </>
  );
}
