import { useEffect, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Printer, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { authJsonFetch, readJsonSafe } from "@/lib/auth-fetch";
import { formatDate } from "@/lib/utils";

interface Filer {
  legalName: string;
  ein: string;
  street: string;
  city: string;
  state: string;
  zip: string;
  contactName: string;
  phone: string;
  email: string;
}

interface Recipient {
  vendorId: string;
  vendorName: string;
  form: "1099-NEC" | "1099-MISC";
  box: string;
  amount: number;
  name: string;
  businessName: string;
  tinType: string;
  tin: string;
  street: string;
  city: string;
  state: string;
  zip: string;
  problems: string[];
  warnings: string[];
}

interface Filing {
  year: number;
  dueDate: string;
  yearOpen: boolean;
  threshold: number;
  filer: Filer;
  filerSaved: boolean;
  filerMissing: string[];
  recipients: Recipient[];
  unmatched: { count: number; total: number };
}

interface Sheet extends Filing {
  leftOut: { name: string; problems: string[] }[];
}

async function request<T>(path: string, method: string, body?: unknown): Promise<T> {
  const res = await authJsonFetch(path, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data = await readJsonSafe<any>(res);
  if (!res.ok) throw new Error(data?.message || data?.error || "Something went wrong. Try again.");
  return data as T;
}

const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
const day = (ymd: string) => formatDate(`${ymd}T12:00:00`);

const FILER_INPUTS: { name: keyof Filer; label: string; span?: boolean; maxLength: number }[] = [
  { name: "legalName", label: "Legal name (as the IRS has it)", span: true, maxLength: 200 },
  { name: "ein", label: "EIN", maxLength: 20 },
  { name: "phone", label: "Phone", maxLength: 30 },
  { name: "street", label: "Street address", span: true, maxLength: 200 },
  { name: "city", label: "City", maxLength: 100 },
  { name: "state", label: "State", maxLength: 2 },
  { name: "zip", label: "ZIP code", maxLength: 10 },
  { name: "contactName", label: "Contact person", maxLength: 200 },
  { name: "email", label: "Email (optional)", span: true, maxLength: 200 },
];

function FilerForm({ filing, onSaved }: { filing: Filing; onSaved: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.currentTarget));
    setBusy(true);
    try {
      await request("/api/1099s/filer", "PUT", body);
      toast.success("Organization details saved");
      await onSaved();
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={save} className="rounded-xl border border-border bg-card p-4 shadow-sm">
      <h3 className="text-sm font-medium">Your organization</h3>
      {filing.filerMissing.length > 0 ? (
        <p className="mt-1 flex items-start gap-1.5 text-sm text-amber-700">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          Still needed: {filing.filerMissing.join(", ")}.
        </p>
      ) : (
        <p className="mt-1 text-sm text-muted-foreground">
          {filing.filerSaved ? "Complete." : "Filled in from your organization record. Check it, then save."}
        </p>
      )}
      <div className="mt-3 grid gap-3 sm:grid-cols-4">
        {FILER_INPUTS.map((f) => (
          <label key={f.name} className={f.span ? "block space-y-1 sm:col-span-2" : "block space-y-1"}>
            <span className="text-xs font-medium text-muted-foreground">{f.label}</span>
            <Input name={f.name} maxLength={f.maxLength} defaultValue={filing.filer[f.name]} className="bg-background" />
          </label>
        ))}
      </div>
      <div className="mt-3 flex justify-end">
        <Button size="sm" type="submit" disabled={busy}>{busy ? "Saving…" : "Save details"}</Button>
      </div>
    </form>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid grid-cols-[11rem_1fr] gap-3 py-0.5">
      <dt className="text-neutral-500">{label}</dt>
      <dd className="break-words font-medium">{value || "—"}</dd>
    </div>
  );
}

/**
 * Covers the screen, and is the only thing that prints. It lives outside the app's root element so
 * the print rule below can hide everything else.
 */
function FilingSheet({ sheet, onClose }: { sheet: Sheet; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const { filer } = sheet;
  return createPortal(
    <div id="filing-sheet" role="dialog" aria-modal="true" aria-label={`${sheet.year} 1099 filing sheet`} className="fixed inset-0 z-[100] overflow-y-auto bg-white text-neutral-900">
      <style>{`@media print {
        body > *:not(#filing-sheet) { display: none !important; }
        #filing-sheet { position: static !important; overflow: visible !important; }
      }`}</style>
      <div className="mx-auto max-w-2xl px-5 py-6 text-sm">
        <div className="mb-4 flex flex-wrap justify-end gap-2 print:hidden">
          <Button size="sm" variant="outline" onClick={() => window.print()}><Printer className="mr-1.5 h-4 w-4" /> Print</Button>
          <Button size="sm" onClick={onClose} autoFocus><X className="mr-1.5 h-4 w-4" /> Close</Button>
        </div>
        <h2 className="text-lg font-bold">{sheet.year} 1099 filing sheet</h2>
        <p className="mt-1 text-neutral-600">
          Due {day(sheet.dueDate)}. This page shows full Social Security and tax ID numbers. Keep it private, and destroy any
          printed or saved copy once you've filed.
        </p>

        <section className="mt-5 break-inside-avoid rounded-lg border border-neutral-300 p-4">
          <h3 className="mb-2 font-bold">Payer (your organization)</h3>
          <dl>
            <Field label="Name" value={filer.legalName} />
            <Field label="EIN" value={filer.ein} />
            <Field label="Street address" value={filer.street} />
            <Field label="City" value={filer.city} />
            <Field label="State" value={filer.state} />
            <Field label="ZIP code" value={filer.zip} />
            <Field label="Contact person" value={filer.contactName} />
            <Field label="Phone" value={filer.phone} />
            <Field label="Email" value={filer.email} />
          </dl>
          {sheet.filerMissing.length > 0 && <p className="mt-2 font-medium text-red-700">Still needed: {sheet.filerMissing.join(", ")}.</p>}
        </section>

        {sheet.recipients.map((r, i) => (
          <section key={r.vendorId} className="mt-4 break-inside-avoid rounded-lg border border-neutral-300 p-4">
            <h3 className="mb-2 font-bold">{i + 1} of {sheet.recipients.length}: Form {r.form}</h3>
            <dl>
              <Field label="Recipient name" value={r.name} />
              {r.businessName && <Field label="Business name" value={r.businessName} />}
              <Field label={r.tinType || "Tax ID"} value={r.tin} />
              <Field label="Street address" value={r.street} />
              <Field label="City" value={r.city} />
              <Field label="State" value={r.state} />
              <Field label="ZIP code" value={r.zip} />
              <Field label={r.box} value={money(r.amount)} />
            </dl>
            {r.warnings.map((w) => <p key={w} className="mt-2 font-medium text-amber-700">{w}</p>)}
          </section>
        ))}

        {sheet.leftOut.length > 0 && (
          <section className="mt-4 break-inside-avoid rounded-lg border border-red-300 p-4">
            <h3 className="mb-2 font-bold text-red-700">Not on this sheet yet</h3>
            <ul className="space-y-1">
              {sheet.leftOut.map((r, i) => <li key={i}><span className="font-medium">{r.name}:</span> {r.problems.join(" ")}</li>)}
            </ul>
          </section>
        )}
        <p className="mt-4 text-neutral-600">
          MissionLedger doesn't record tax withheld from these payments. If you withheld federal income tax from any of them, enter it
          in box 4.
        </p>
      </div>
    </div>,
    document.body,
  );
}

export function FilingTab({
  year,
  onW9,
  onVendor,
  onMatchPayees,
}: {
  year: number;
  onW9: (vendorId: string) => void;
  onVendor: (vendorId: string) => void;
  onMatchPayees: () => void;
}) {
  const queryClient = useQueryClient();
  // Kept in component state only, so full tax IDs are never left in the query cache.
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [opening, setOpening] = useState(false);
  const query = useQuery<Filing>({
    queryKey: ["1099s", "filing", year],
    queryFn: () => request(`/api/1099s/filing?year=${year}`, "GET"),
    retry: false,
  });
  const reload = () => queryClient.invalidateQueries({ queryKey: ["1099s", "filing"] });

  if (query.isError) {
    return (
      <p className="rounded-xl border border-border bg-card py-12 text-center text-sm text-muted-foreground">
        The filing details couldn't be loaded. Refresh the page to try again.
      </p>
    );
  }
  const filing = query.data;
  if (!filing) return <p className="py-12 text-center text-sm text-muted-foreground">Checking what's ready to file…</p>;

  const ready = filing.recipients.filter((r) => r.problems.length === 0);
  const open = async () => {
    setOpening(true);
    try {
      setSheet(await request<Sheet>("/api/1099s/filing-sheet", "POST", { year }));
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setOpening(false);
    }
  };

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Check everything here, then type it into your filing service. {filing.year} forms are due to the IRS and to each recipient by{" "}
        <span className="font-medium text-foreground">{day(filing.dueDate)}</span>.
        {filing.yearOpen && ` ${filing.year} isn't over, so totals can still change.`}
      </p>

      {filing.unmatched.count > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-amber-900">
          <AlertTriangle className="h-5 w-5 shrink-0" />
          <p className="min-w-[12rem] flex-1 text-sm">
            <span className="font-medium">
              Someone may be missing: {filing.unmatched.count === 1 ? "1 bank payee" : `${filing.unmatched.count} bank payees`} at{" "}
              {money(filing.threshold)} or more ({money(filing.unmatched.total)})
            </span>{" "}
            {filing.unmatched.count === 1 ? "isn't" : "aren't"} matched to a vendor.
          </p>
          <Button size="sm" variant="outline" className="bg-white" onClick={onMatchPayees}>Match payees</Button>
        </div>
      )}

      {/* Remounted when the stored values change, so the fields show what was saved. */}
      <FilerForm key={JSON.stringify(filing.filer)} filing={filing} onSaved={reload} />

      <div className="rounded-xl border border-border bg-card shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border p-4">
          <div>
            <h3 className="text-sm font-medium">Who gets a form</h3>
            <p className="text-xs text-muted-foreground">
              {ready.length} of {filing.recipients.length} ready. If someone here shouldn't get one, open them and choose "No 1099".
            </p>
          </div>
          <div className="sm:text-right">
            <Button size="sm" disabled={!ready.length || opening} onClick={() => void open()}>
              {opening ? "Opening…" : "Open filing sheet"}
            </Button>
            <p className="mt-1 text-xs text-muted-foreground">Shows full SSNs. Each opening is logged.</p>
          </div>
        </div>
        {filing.recipients.length === 0 ? (
          <p className="py-12 text-center text-sm text-muted-foreground">Nobody needs a 1099 for {filing.year} so far.</p>
        ) : (
          <ul className="divide-y divide-border">
            {filing.recipients.map((r) => (
              <li key={r.vendorId} className="flex flex-col gap-2 p-4 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0">
                  <p className="flex items-center gap-2 text-sm font-medium">
                    {r.problems.length === 0 && <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" aria-label="Ready" />}
                    <span className="break-words">{r.name}</span>
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {r.form} · {money(r.amount)}
                    {r.tin && ` · ${r.tinType || "Tax ID"} ${r.tin}`}
                    {r.name !== r.vendorName && ` · listed as ${r.vendorName}`}
                  </p>
                  {r.problems.length > 0 && (
                    <ul className="mt-1 space-y-0.5 text-xs text-red-700">
                      {r.problems.map((p) => <li key={p}>{p}</li>)}
                    </ul>
                  )}
                  {r.warnings.map((w) => <p key={w} className="mt-1 text-xs text-amber-700">{w}</p>)}
                </div>
                <div className="flex shrink-0 gap-2">
                  <Button size="sm" variant="outline" onClick={() => onW9(r.vendorId)} aria-label={`W-9 for ${r.vendorName}`}>W-9</Button>
                  <Button size="sm" variant="outline" onClick={() => onVendor(r.vendorId)} aria-label={`Open ${r.vendorName}`}>Open</Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {sheet && <FilingSheet sheet={sheet} onClose={() => setSheet(null)} />}
    </div>
  );
}
