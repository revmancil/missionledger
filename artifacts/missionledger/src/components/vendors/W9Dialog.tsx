import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getGetVendorsQueryKey } from "@workspace/api-client-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Download, FileText, Lock, Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { authJsonFetch, readJsonSafe } from "@/lib/auth-fetch";
import { formatDate } from "@/lib/utils";

export interface W9 {
  id: string;
  vendorId: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  legalName: string;
  businessName: string | null;
  taxClassification: string;
  tinType: "SSN" | "EIN" | null;
  street: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  signedDate: string | null;
  uploadedByName: string | null;
  createdAt: string;
}

const CLASSIFICATIONS: { value: string; label: string }[] = [
  { value: "INDIVIDUAL", label: "Individual / sole proprietor / single-member LLC" },
  { value: "C_CORP", label: "C corporation" },
  { value: "S_CORP", label: "S corporation" },
  { value: "PARTNERSHIP", label: "Partnership" },
  { value: "TRUST_ESTATE", label: "Trust or estate" },
  { value: "LLC_C", label: "LLC taxed as a C corporation" },
  { value: "LLC_S", label: "LLC taxed as an S corporation" },
  { value: "LLC_P", label: "LLC taxed as a partnership" },
  { value: "OTHER", label: "Other" },
];

const MAX_FILE_BYTES = 10 * 1024 * 1024;

async function errorFrom(res: Response, fallback: string): Promise<Error> {
  const body = await readJsonSafe<{ error?: string; message?: string }>(res);
  return new Error(body?.message || body?.error || fallback);
}

/** Current W-9 per vendor. Only fetched for people with finance access; the API enforces that too. */
export function useW9Status(enabled: boolean) {
  return useQuery<W9[]>({
    queryKey: ["w9s"],
    enabled,
    queryFn: async () => {
      const res = await authJsonFetch("/api/w9s");
      if (!res.ok) throw await errorFrom(res, "Could not load W-9s");
      return (await res.json()) as W9[];
    },
    retry: false,
  });
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("That file could not be read."));
    reader.readAsDataURL(file);
  });
}

async function download(w9: W9) {
  try {
    const res = await authJsonFetch(`/api/w9s/${w9.id}/file`, { cache: "no-store" });
    if (!res.ok) throw await errorFrom(res, "Could not download the W-9");
    const url = URL.createObjectURL(await res.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = w9.fileName;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  } catch (err: any) {
    toast.error(err.message || "Could not download the W-9");
  }
}

function Field({ label, optional, children }: { label: string; optional?: boolean; children: React.ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-sm font-medium">
        {label}
        {optional && <span className="font-normal text-muted-foreground"> (optional)</span>}
      </span>
      {children}
    </label>
  );
}

const selectClass =
  "flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

function W9Form({
  vendor,
  existing,
  onDone,
  onCancel,
}: {
  vendor: { id: string; name: string; hasTaxId: boolean; taxIdMasked: string | null };
  existing: W9 | null;
  onDone: () => void;
  onCancel: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    const fd = new FormData(e.currentTarget);
    const value = (name: string) => String(fd.get(name) ?? "").trim();
    const payload: Record<string, string> = {
      legalName: value("legalName"),
      businessName: value("businessName"),
      taxClassification: value("taxClassification"),
      tinType: value("tinType"),
      tin: value("tin"),
      street: value("street"),
      city: value("city"),
      state: value("state"),
      zip: value("zip"),
      signedDate: value("signedDate"),
    };

    setSaving(true);
    try {
      if (!existing) {
        const file = fd.get("file");
        if (!(file instanceof File) || file.size === 0) throw new Error("Choose the W-9 file to upload.");
        if (file.size > MAX_FILE_BYTES) throw new Error("That file is over 10 MB. Try a smaller scan.");
        payload.fileName = file.name;
        payload.fileData = await readAsDataUrl(file);
      }
      const res = await authJsonFetch(existing ? `/api/w9s/${existing.id}` : `/api/w9s/vendor/${vendor.id}`, {
        method: existing ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw await errorFrom(res, "Could not save the W-9");
      toast.success(existing ? "W-9 details updated" : "W-9 saved");
      onDone();
    } catch (err: any) {
      setError(err.message || "Could not save the W-9");
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      {!existing && (
        <Field label="Signed W-9 (PDF or photo, up to 10 MB)">
          <Input name="file" type="file" accept=".pdf,.jpg,.jpeg,.png,.heic,.heif,.webp,application/pdf,image/*" required />
        </Field>
      )}

      <Field label="Name (line 1)">
        <Input name="legalName" required maxLength={200} defaultValue={existing?.legalName ?? vendor.name} />
      </Field>
      <Field label="Business name, if different (line 2)" optional>
        <Input name="businessName" maxLength={200} defaultValue={existing?.businessName ?? ""} />
      </Field>
      <Field label="Tax classification (line 3)">
        <select name="taxClassification" required className={selectClass} defaultValue={existing?.taxClassification ?? ""}>
          <option value="" disabled>Choose the box that's checked</option>
          {CLASSIFICATIONS.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
        </select>
      </Field>

      <Field label="Street address (line 5)" optional>
        <Input name="street" maxLength={200} defaultValue={existing?.street ?? ""} />
      </Field>
      <div className="grid grid-cols-6 gap-3">
        <div className="col-span-6 sm:col-span-3">
          <Field label="City"><Input name="city" maxLength={100} defaultValue={existing?.city ?? ""} /></Field>
        </div>
        <div className="col-span-2 sm:col-span-1">
          <Field label="State"><Input name="state" maxLength={50} defaultValue={existing?.state ?? ""} /></Field>
        </div>
        <div className="col-span-4 sm:col-span-2">
          <Field label="ZIP"><Input name="zip" maxLength={20} defaultValue={existing?.zip ?? ""} /></Field>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <Field label="Tax ID type" optional>
          <select name="tinType" className={selectClass} defaultValue={existing?.tinType ?? ""}>
            <option value="">—</option>
            <option value="SSN">SSN</option>
            <option value="EIN">EIN</option>
          </select>
        </Field>
        <div className="sm:col-span-2">
          <Field label="SSN or EIN" optional>
            <Input
              name="tin"
              autoComplete="off"
              inputMode="numeric"
              placeholder={vendor.hasTaxId ? `On file (${vendor.taxIdMasked ?? "••••"}). Type to replace.` : "Nine digits"}
            />
          </Field>
        </div>
      </div>

      <Field label="Date signed" optional>
        <Input name="signedDate" type="date" defaultValue={existing?.signedDate ?? ""} />
      </Field>

      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

      <div className="flex justify-end gap-2 pt-1">
        <Button type="button" variant="outline" onClick={onCancel} disabled={saving}>Cancel</Button>
        <Button type="submit" disabled={saving}>
          {saving ? "Saving…" : existing ? "Save changes" : "Save W-9"}
        </Button>
      </div>
    </form>
  );
}

export function W9Dialog({
  vendor,
  canAdd,
  onClose,
}: {
  vendor: { id: string; name: string; hasTaxId: boolean; taxIdMasked: string | null } | null;
  /** Adding and editing are Enterprise features; viewing and deleting are not. */
  canAdd: boolean;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  // null = list view; "new" = add form; a W9 = edit form
  const [form, setForm] = useState<"new" | W9 | null>(null);

  const history = useQuery<W9[]>({
    queryKey: ["w9s", "vendor", vendor?.id],
    enabled: !!vendor,
    queryFn: async () => {
      const res = await authJsonFetch(`/api/w9s/vendor/${vendor!.id}`);
      if (!res.ok) throw await errorFrom(res, "Could not load W-9s");
      return (await res.json()) as W9[];
    },
    retry: false,
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["w9s"] });
    void queryClient.invalidateQueries({ queryKey: ["1099s"] });
    void queryClient.invalidateQueries({ queryKey: getGetVendorsQueryKey() });
  };

  const remove = async (w9: W9) => {
    if (!confirm(`Permanently delete the W-9 "${w9.fileName}"? This can't be undone.`)) return;
    try {
      const res = await authJsonFetch(`/api/w9s/${w9.id}`, { method: "DELETE" });
      if (!res.ok) throw await errorFrom(res, "Could not delete the W-9");
      toast.success("W-9 deleted");
      refresh();
    } catch (err: any) {
      toast.error(err.message || "Could not delete the W-9");
    }
  };

  const close = () => {
    setForm(null);
    onClose();
  };

  if (!vendor) return null;
  const items = history.data ?? [];
  const showForm = form !== null || (canAdd && history.isSuccess && items.length === 0);

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent className="sm:max-w-[560px] max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>W-9 for {vendor.name}</DialogTitle>
          <DialogDescription className="flex items-start gap-1.5">
            <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>Encrypted, and visible only to people with finance access. Downloads are recorded in the audit log.</span>
          </DialogDescription>
        </DialogHeader>

        {history.isPending ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Loading…</p>
        ) : history.isError ? (
          <p className="py-6 text-center text-sm text-destructive">{(history.error as Error).message}</p>
        ) : showForm ? (
          <W9Form
            key={form && form !== "new" ? form.id : "new"}
            vendor={vendor}
            existing={form && form !== "new" ? form : null}
            onDone={() => { setForm(null); refresh(); }}
            onCancel={() => (items.length === 0 ? close() : setForm(null))}
          />
        ) : (
          <div className="space-y-3">
            {items.length === 0 && (
              <p className="py-4 text-center text-sm text-muted-foreground">No W-9 on file.</p>
            )}
            {items.map((w9, i) => (
              <div key={w9.id} className={`rounded-lg border p-3 ${i === 0 ? "border-border" : "border-border/60 bg-muted/30"}`}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="flex items-center gap-2 text-sm font-medium">
                      <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                      <span className="truncate">{w9.legalName}</span>
                      <span className={`shrink-0 rounded-md px-1.5 py-0.5 text-xs font-medium ${i === 0 ? "bg-emerald-100 text-emerald-700" : "bg-muted text-muted-foreground"}`}>
                        {i === 0 ? "Current" : "Older"}
                      </span>
                    </p>
                    {w9.businessName && <p className="mt-1 text-xs text-muted-foreground">{w9.businessName}</p>}
                    <p className="mt-1 text-xs text-muted-foreground">
                      {CLASSIFICATIONS.find((c) => c.value === w9.taxClassification)?.label ?? w9.taxClassification}
                      {w9.tinType ? ` · ${w9.tinType}` : ""}
                    </p>
                    {(w9.street || w9.city || w9.state || w9.zip) && (
                      <p className="mt-1 text-xs text-muted-foreground">
                        {[w9.street, w9.city, [w9.state, w9.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ")}
                      </p>
                    )}
                    <p className="mt-1 text-xs text-muted-foreground">
                      {w9.signedDate ? `Signed ${formatDate(`${w9.signedDate}T12:00:00`)} · ` : ""}
                      Added {formatDate(w9.createdAt)}{w9.uploadedByName ? ` by ${w9.uploadedByName}` : ""}
                    </p>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <Button variant="ghost" size="icon" className="h-8 w-8" title="Download" aria-label="Download W-9" onClick={() => void download(w9)}>
                      <Download className="h-4 w-4" />
                    </Button>
                    {canAdd && (
                      <Button variant="ghost" size="icon" className="h-8 w-8" title="Edit details" aria-label="Edit W-9 details" onClick={() => setForm(w9)}>
                        <Pencil className="h-4 w-4" />
                      </Button>
                    )}
                    <Button variant="ghost" size="icon" className="h-8 w-8 text-destructive hover:bg-destructive/10" title="Delete" aria-label="Delete W-9" onClick={() => void remove(w9)}>
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              </div>
            ))}
            {canAdd && (
              <Button variant="outline" className="w-full" onClick={() => setForm("new")}>
                <Plus className="mr-2 h-4 w-4" /> {items.length ? "Add a newer W-9" : "Add W-9"}
              </Button>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
