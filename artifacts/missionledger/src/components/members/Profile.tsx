import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { memberApi, usDate, ROLE_LABELS, STATUS_LABELS, type Person } from "./api";
import { PersonForm } from "./PersonForm";

interface ProfileData {
  person: Person;
  household: { id: string; name: string; members: { id: string; name: string; role: string | null }[] } | null;
  groups: { id: string; name: string }[];
  giving?: {
    total: number;
    unclearGifts: number;
    gifts: { id: string; date: string; amount: number; fund: string | null }[];
    pledges: { id: string; totalAmount: number; paidAmount: number; status: string; pledgeDate: string }[];
  };
  pastoralNotes?: { id: string; note: string; authorName: string | null; createdAt: string; mine: boolean }[];
}

const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

export function Profile({ id, onOpen, onClose }: { id: string; onOpen: (id: string) => void; onClose: () => void }) {
  const client = useQueryClient();
  const { data, error } = useQuery({ queryKey: ["member", id], queryFn: () => memberApi<ProfileData>(`/api/members/${id}`), retry: false });
  const [editing, setEditing] = useState(false);
  const [merging, setMerging] = useState(false);
  const [mergeSearch, setMergeSearch] = useState("");
  const [note, setNote] = useState("");
  const matches = useQuery({
    queryKey: ["members", "merge", mergeSearch],
    queryFn: () => memberApi<{ people: Person[] }>(`/api/members?inactive=true&search=${encodeURIComponent(mergeSearch)}`),
    enabled: merging && mergeSearch.trim().length > 1,
  });

  const refresh = async () => {
    for (const key of ["members", "member", "member-households", "member-groups"]) await client.invalidateQueries({ queryKey: [key] });
  };
  const run = async (work: () => Promise<unknown>, done: string) => {
    try {
      await work();
      await refresh();
      toast.success(done);
    } catch (err) {
      toast.error((err as Error).message);
    }
  };

  const person = data?.person;
  const row = (label: string, value: string | null | undefined) => (
    <div className="flex gap-3">
      <dt className="w-28 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{value || "—"}</dd>
    </div>
  );
  const heading = "text-xs font-semibold uppercase tracking-wider text-muted-foreground";

  if (editing && data) {
    return <PersonForm person={data.person} groupIds={data.groups.map((g) => g.id)} onClose={() => setEditing(false)} />;
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-[620px] max-h-[90vh] overflow-y-auto">
        <DialogHeader><DialogTitle>{person?.name ?? "Loading…"}</DialogTitle></DialogHeader>
        {error && <p className="text-sm text-destructive">{(error as Error).message}</p>}
        {data && person && (
          <div className="space-y-5 text-sm">
            <dl className="space-y-1">
              {row("Status", STATUS_LABELS[person.status] + (person.isActive ? "" : " (inactive)"))}
              {row("Email", person.email)}
              {row("Phone", person.phone)}
              {row("Address", person.address)}
              {row("Birthday", usDate(person.birthDate))}
              {row("Joined", usDate(person.joinDate))}
              {row("Baptized", usDate(person.baptismDate))}
              {row("Groups", data.groups.map((g) => g.name).join(", "))}
              {row("Notes", person.notes)}
            </dl>

            {data.household && (
              <section className="space-y-1">
                <h3 className={heading}>{data.household.name}</h3>
                {data.household.members.map((m) => (
                  <div key={m.id}>
                    {m.id === person.id
                      ? <span className="font-medium">{m.name}</span>
                      : <button type="button" className="text-primary underline-offset-2 hover:underline" onClick={() => onOpen(m.id)}>{m.name}</button>}
                    {m.role && <span className="text-muted-foreground"> · {ROLE_LABELS[m.role]}</span>}
                  </div>
                ))}
              </section>
            )}

            {data.giving && (
              <section className="space-y-2">
                <h3 className={heading}>Giving: {money(data.giving.total)}</h3>
                {data.giving.unclearGifts > 0 && (
                  <p className="text-amber-700">
                    {data.giving.unclearGifts} {data.giving.unclearGifts === 1 ? "gift under this name isn't" : "gifts under this name aren't"} counted, because someone else has the same name.
                  </p>
                )}
                {data.giving.gifts.length === 0 && <p className="text-muted-foreground">No gifts recorded.</p>}
                {data.giving.gifts.slice(0, 12).map((g) => (
                  <div key={g.id} className="flex justify-between gap-3">
                    <span>{usDate(g.date)} <span className="text-muted-foreground">{g.fund ?? ""}</span></span>
                    <span className="tabular-nums">{money(g.amount)}</span>
                  </div>
                ))}
                {data.giving.gifts.length > 12 && <p className="text-muted-foreground">and {data.giving.gifts.length - 12} earlier gifts</p>}
                {data.giving.pledges.map((p) => (
                  <div key={p.id} className="flex justify-between gap-3">
                    <span>Pledge of {usDate(p.pledgeDate)} <span className="text-muted-foreground">{p.status.toLowerCase()}</span></span>
                    <span className="tabular-nums">{money(p.paidAmount)} of {money(p.totalAmount)}</span>
                  </div>
                ))}
              </section>
            )}

            {data.pastoralNotes && (
              <section className="space-y-2 rounded-lg border border-border p-3">
                <h3 className={heading}>Pastoral notes (private)</h3>
                {data.pastoralNotes.map((n) => (
                  <div key={n.id} className="border-b border-border/60 pb-2">
                    <p className="whitespace-pre-wrap">{n.note}</p>
                    <p className="text-xs text-muted-foreground">
                      {n.authorName} · {new Date(n.createdAt).toLocaleDateString()}
                      {n.mine && (
                        <button
                          type="button"
                          className="ml-3 text-destructive hover:underline"
                          onClick={() => confirm("Delete this note?") && void run(() => memberApi(`/api/members/notes/${n.id}`, "DELETE"), "Note deleted.")}
                        >
                          Delete
                        </button>
                      )}
                    </p>
                  </div>
                ))}
                <textarea
                  aria-label="New pastoral note"
                  className="min-h-[60px] w-full rounded-md border border-input bg-background p-2"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
                <Button
                  size="sm"
                  disabled={!note.trim()}
                  onClick={() => void run(async () => { await memberApi(`/api/members/${person.id}/notes`, "POST", { note }); setNote(""); }, "Note added.")}
                >
                  Add note
                </Button>
              </section>
            )}

            {merging && (
              <section className="space-y-2 rounded-lg border border-border p-3">
                <p>Find the duplicate. Their gifts, pledges, groups and notes move to <strong>{person.name}</strong>, and the duplicate is removed.</p>
                <Input autoFocus placeholder="Search by name or email" value={mergeSearch} onChange={(e) => setMergeSearch(e.target.value)} />
                {matches.data?.people.filter((p) => p.id !== person.id).slice(0, 8).map((p) => (
                  <div key={p.id} className="flex items-center justify-between gap-3">
                    <span>{p.name} <span className="text-muted-foreground">{p.email ?? p.phone ?? ""}</span></span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        if (!confirm(`Merge "${p.name}" into "${person.name}"? This can't be undone.`)) return;
                        void run(async () => {
                          await memberApi("/api/members/merge", "POST", { keepId: person.id, removeId: p.id });
                          setMerging(false);
                          setMergeSearch("");
                        }, "Merged.");
                      }}
                    >
                      Merge
                    </Button>
                  </div>
                ))}
              </section>
            )}

            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setMerging((m) => !m)}>Merge a duplicate</Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void run(() => memberApi(`/api/members/${person.id}`, "PUT", { isActive: !person.isActive }), person.isActive ? "Marked inactive." : "Marked active.")}
              >
                {person.isActive ? "Mark inactive" : "Mark active"}
              </Button>
              <Button size="sm" onClick={() => setEditing(true)}>Edit</Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
