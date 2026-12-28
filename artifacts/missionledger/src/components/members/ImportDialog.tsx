import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { memberApi, STATUS_LABELS, type Status } from "./api";

interface Preview {
  counts: { new: number; update: number; skip: number };
  rows: { line: number; name: string; status: Status; inactive: boolean; household: string | null; action: "NEW" | "UPDATE" | "SKIP"; note: string }[];
}
interface Batch { id: string; fileName: string; createdAt: string; undoneAt: string | null; summary: { new: number; update: number } }

const ACTIONS = { NEW: "Add", UPDATE: "Already here", SKIP: "Skip" };

function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("We couldn't read that file."));
    reader.readAsDataURL(file);
  });
}

export function ImportDialog({ onClose }: { onClose: () => void }) {
  const client = useQueryClient();
  const batches = useQuery({ queryKey: ["member-imports"], queryFn: () => memberApi<Batch[]>("/api/members/imports") });
  const [file, setFile] = useState<{ name: string; data: string } | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = async () => {
    for (const key of ["members", "member", "member-households", "member-groups", "member-imports"]) {
      await client.invalidateQueries({ queryKey: [key] });
    }
  };
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const choose = (chosen: File | undefined) =>
    chosen && run(async () => {
      setPreview(null);
      const data = await toBase64(chosen);
      setFile({ name: chosen.name, data });
      setPreview(await memberApi<Preview>("/api/members/import/preview", "POST", { fileBase64: data }));
    });

  const commit = () =>
    run(async () => {
      const result = await memberApi<{ new: number; update: number }>("/api/members/import/commit", "POST", {
        fileBase64: file!.data, fileName: file!.name,
      });
      await refresh();
      setPreview(null);
      setFile(null);
      toast.success(`Added ${result.new} people and matched ${result.update}.`);
    });

  const undo = (batch: Batch) =>
    confirm(`Undo the import of ${batch.fileName}? People it added are removed unless something has been recorded for them.`) &&
    run(async () => {
      const result = await memberApi<{ removed: number; kept: number }>(`/api/members/imports/${batch.id}/undo`, "POST", {});
      await refresh();
      toast.success(`Removed ${result.removed} people${result.kept ? `, kept ${result.kept} with records` : ""}.`);
    });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-[720px] max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Import a member list</DialogTitle>
          <DialogDescription>
            An Excel (.xlsx) or CSV file with a Name column, or First Name and Last Name. Email, Phone, Address, City, State,
            Zip, Status, Household, Family Role, Birthday, Join Date, Baptism Date, Groups and Notes are read if present.
            Nothing is saved until you confirm, and details already on file are never overwritten.
          </DialogDescription>
        </DialogHeader>
        <input type="file" accept=".csv,.xlsx" aria-label="Member list file" onChange={(e) => void choose(e.target.files?.[0])} />
        {busy && <p className="text-sm text-muted-foreground">Working…</p>}
        {preview && (
          <div className="space-y-3">
            <p className="text-sm">
              <strong>{preview.counts.new}</strong> to add, <strong>{preview.counts.update}</strong> already here,{" "}
              <strong>{preview.counts.skip}</strong> to skip.
            </p>
            <div className="max-h-[320px] overflow-auto rounded-lg border border-border">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-muted">
                  <tr><th className="p-2 text-left">Name</th><th className="p-2 text-left">Status</th><th className="p-2 text-left">Household</th><th className="p-2 text-left">What happens</th></tr>
                </thead>
                <tbody>
                  {preview.rows.slice(0, 500).map((r) => (
                    <tr key={r.line} className="border-t border-border/60">
                      <td className="p-2">{r.name}</td>
                      <td className="p-2">{STATUS_LABELS[r.status]}{r.inactive ? " (inactive)" : ""}</td>
                      <td className="p-2">{r.household ?? "—"}</td>
                      <td className="p-2">{ACTIONS[r.action]}{r.note && <div className="text-xs text-amber-700">{r.note}</div>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {preview.rows.length > 500 && <p className="text-xs text-muted-foreground">Showing the first 500 rows. All of them are imported.</p>}
            <div className="flex justify-end">
              <Button onClick={() => void commit()} disabled={busy || preview.counts.new + preview.counts.update === 0}>Import</Button>
            </div>
          </div>
        )}
        {!!batches.data?.length && (
          <div className="space-y-2 border-t border-border pt-3 text-sm">
            <h3 className="font-medium">Earlier imports</h3>
            {batches.data.map((b) => (
              <div key={b.id} className="flex items-center justify-between gap-3">
                <span>
                  {b.fileName} <span className="text-muted-foreground">· {new Date(b.createdAt).toLocaleDateString()} · {b.summary.new} added</span>
                </span>
                {b.undoneAt
                  ? <span className="text-muted-foreground">Undone</span>
                  : <Button size="sm" variant="outline" disabled={busy} onClick={() => void undo(b)}>Undo</Button>}
              </div>
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
