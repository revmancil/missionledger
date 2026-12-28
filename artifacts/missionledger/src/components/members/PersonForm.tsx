import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  memberApi, selectClass, STATUS_LABELS, ROLE_LABELS,
  type Group, type Household, type Person, type Status,
} from "./api";

const NEW_HOUSEHOLD = "__new";

export function PersonForm({ person, groupIds, onClose }: { person: Person | null; groupIds: string[]; onClose: (savedId?: string) => void }) {
  const client = useQueryClient();
  const households = useQuery({ queryKey: ["member-households"], queryFn: () => memberApi<Household[]>("/api/members/households") });
  const groups = useQuery({ queryKey: ["member-groups"], queryFn: () => memberApi<Group[]>("/api/members/groups") });
  const [form, setForm] = useState({
    name: person?.name ?? "",
    status: (person?.status ?? "MEMBER") as Status,
    email: person?.email ?? "",
    phone: person?.phone ?? "",
    address: person?.address ?? "",
    birthDate: person?.birthDate ?? "",
    joinDate: person?.joinDate ?? "",
    baptismDate: person?.baptismDate ?? "",
    householdId: person?.householdId ?? "",
    householdRole: person?.householdRole ?? "",
    newHousehold: "",
    notes: person?.notes ?? "",
  });
  const [chosen, setChosen] = useState<string[]>(groupIds);
  const [saving, setSaving] = useState(false);
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [key]: e.target.value }));

  async function save(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const { householdId, newHousehold, ...rest } = form;
      const body = {
        ...rest,
        ...(householdId === NEW_HOUSEHOLD ? { newHousehold: newHousehold || `${form.name.split(" ").pop()} household` } : { householdId }),
        groupIds: chosen,
      };
      const saved = person
        ? await memberApi(`/api/members/${person.id}`, "PUT", body).then(() => person.id)
        : await memberApi<{ id: string }>("/api/members", "POST", body).then((r) => r.id);
      for (const key of ["members", "member", "member-households", "member-groups"]) await client.invalidateQueries({ queryKey: [key] });
      toast.success(person ? "Saved." : "Added.");
      onClose(saved);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const field = (label: string, key: keyof typeof form, type = "text") => (
    <label className="space-y-1 text-sm font-medium">
      {label}
      <Input type={type} value={form[key]} onChange={set(key)} />
    </label>
  );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-[560px] max-h-[90vh] overflow-y-auto">
        <DialogHeader><DialogTitle>{person ? "Edit person" : "Add person"}</DialogTitle></DialogHeader>
        <form onSubmit={save} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-sm font-medium">
              Name
              <Input required value={form.name} onChange={set("name")} />
            </label>
            <label className="space-y-1 text-sm font-medium">
              Status
              <select className={selectClass} value={form.status} onChange={set("status")}>
                {Object.entries(STATUS_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </label>
            {field("Email", "email", "email")}
            {field("Phone", "phone")}
          </div>
          <label className="block space-y-1 text-sm font-medium">
            Mailing address
            <Input value={form.address} onChange={set("address")} />
          </label>
          <div className="grid gap-3 sm:grid-cols-3">
            {field("Birthday", "birthDate", "date")}
            {field("Joined", "joinDate", "date")}
            {field("Baptized", "baptismDate", "date")}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-sm font-medium">
              Household
              <select className={selectClass} value={form.householdId} onChange={set("householdId")}>
                <option value="">None</option>
                <option value={NEW_HOUSEHOLD}>New household…</option>
                {households.data?.map((h) => (
                  <option key={h.id} value={h.id}>{h.name}{h.members.length ? ` (${h.members.slice(0, 2).join(", ")})` : ""}</option>
                ))}
              </select>
            </label>
            {form.householdId && (
              <label className="space-y-1 text-sm font-medium">
                Role in household
                <select className={selectClass} value={form.householdRole} onChange={set("householdRole")}>
                  <option value="">Not set</option>
                  {Object.entries(ROLE_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              </label>
            )}
            {form.householdId === NEW_HOUSEHOLD && field("New household name", "newHousehold")}
          </div>
          {!!groups.data?.length && (
            <fieldset className="space-y-1">
              <legend className="text-sm font-medium">Groups and ministries</legend>
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {groups.data.map((g) => (
                  <label key={g.id} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="h-4 w-4"
                      checked={chosen.includes(g.id)}
                      onChange={(e) => setChosen((c) => (e.target.checked ? [...c, g.id] : c.filter((id) => id !== g.id)))}
                    />
                    {g.name}
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          <label className="block space-y-1 text-sm font-medium">
            General notes
            <textarea className="min-h-[70px] w-full rounded-md border border-input bg-background p-2 text-sm font-normal" value={form.notes} onChange={set("notes")} />
          </label>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => onClose()}>Cancel</Button>
            <Button type="submit" disabled={saving}>{saving ? "Saving…" : "Save"}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
