import { useEffect, useState } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Plus, Search, Upload, Users } from "lucide-react";
import { AppLayout } from "@/components/layout/AppLayout";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { memberApi, filterClass, STATUS_LABELS, type Group, type Person } from "@/components/members/api";
import { PersonForm } from "@/components/members/PersonForm";
import { Profile } from "@/components/members/Profile";
import { ImportDialog } from "@/components/members/ImportDialog";

function GroupsDialog({ groups, onClose }: { groups: Group[]; onClose: () => void }) {
  const client = useQueryClient();
  const [name, setName] = useState("");
  const run = async (work: () => Promise<unknown>) => {
    try {
      await work();
      await client.invalidateQueries({ queryKey: ["member-groups"] });
      await client.invalidateQueries({ queryKey: ["member"] });
    } catch (err) {
      toast.error((err as Error).message);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-[440px] max-h-[90vh] overflow-y-auto">
        <DialogHeader><DialogTitle>Groups and ministries</DialogTitle></DialogHeader>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => { await memberApi("/api/members/groups", "POST", { name }); setName(""); });
          }}
        >
          <Input required placeholder="Ushers, Choir, Youth…" value={name} onChange={(e) => setName(e.target.value)} />
          <Button type="submit">Add</Button>
        </form>
        {groups.map((g) => (
          <div key={g.id} className="flex items-center justify-between text-sm">
            <span>{g.name} <span className="text-muted-foreground">· {g.count}</span></span>
            <Button
              size="sm"
              variant="ghost"
              className="text-destructive"
              onClick={() => confirm(`Delete the group "${g.name}"? The people in it are not deleted.`) && void run(() => memberApi(`/api/members/groups/${g.id}`, "DELETE"))}
            >
              Delete
            </Button>
          </div>
        ))}
      </DialogContent>
    </Dialog>
  );
}

export default function MembersPage() {
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [groupId, setGroupId] = useState("");
  const [inactive, setInactive] = useState(false);
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"add" | "import" | "groups" | null>(null);

  useEffect(() => {
    const handle = setTimeout(() => { setQuery(search); setPage(1); }, 250);
    return () => clearTimeout(handle);
  }, [search]);

  const list = useQuery({
    queryKey: ["members", query, status, groupId, inactive, page],
    queryFn: () => {
      const params = new URLSearchParams({ search: query, status, groupId, inactive: String(inactive), page: String(page) });
      return memberApi<{ people: Person[]; total: number; pageSize: number }>(`/api/members?${params}`);
    },
    placeholderData: keepPreviousData,
    retry: false,
  });
  const groups = useQuery({ queryKey: ["member-groups"], queryFn: () => memberApi<Group[]>("/api/members/groups"), retry: false });

  if (list.error) {
    return (
      <AppLayout title="Members">
        <p className="text-muted-foreground">{(list.error as Error).message}</p>
      </AppLayout>
    );
  }

  const people = list.data?.people ?? [];
  const pages = list.data ? Math.max(1, Math.ceil(list.data.total / list.data.pageSize)) : 1;

  return (
    <AppLayout title="Members">
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="relative w-full max-w-xs">
          <Search className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input placeholder="Name, email, phone or household" className="bg-card pl-9" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <select aria-label="Status" className={filterClass} value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
          <option value="">Every status</option>
          {Object.entries(STATUS_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <select aria-label="Group" className={filterClass} value={groupId} onChange={(e) => { setGroupId(e.target.value); setPage(1); }}>
          <option value="">Every group</option>
          {groups.data?.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
        </select>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="h-4 w-4" checked={inactive} onChange={(e) => { setInactive(e.target.checked); setPage(1); }} />
          Show inactive
        </label>
        <div className="ml-auto flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => setDialog("groups")}><Users className="mr-2 h-4 w-4" />Groups</Button>
          <Button variant="outline" onClick={() => setDialog("import")}><Upload className="mr-2 h-4 w-4" />Import list</Button>
          <Button onClick={() => setDialog("add")}><Plus className="mr-2 h-4 w-4" />Add person</Button>
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
        <div className="overflow-x-auto">
          <Table>
            <TableHeader className="bg-muted/50">
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Household</TableHead>
                <TableHead>Email</TableHead>
                <TableHead>Phone</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.isLoading ? (
                <TableRow><TableCell colSpan={5} className="py-8 text-center text-muted-foreground">Loading…</TableCell></TableRow>
              ) : people.length === 0 ? (
                <TableRow><TableCell colSpan={5} className="py-10 text-center text-muted-foreground">No one matches. Add a person or import your member list.</TableCell></TableRow>
              ) : people.map((p) => (
                <TableRow key={p.id} className={`cursor-pointer ${p.isActive ? "" : "opacity-60"}`} onClick={() => setOpenId(p.id)}>
                  <TableCell className="font-medium">
                    <button type="button" className="text-left hover:underline">{p.name}</button>
                  </TableCell>
                  <TableCell>{STATUS_LABELS[p.status]}</TableCell>
                  <TableCell className="text-muted-foreground">{p.householdName || "—"}</TableCell>
                  <TableCell className="text-muted-foreground">{p.email || "—"}</TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{p.phone || "—"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </div>

      <div className="mt-3 flex items-center justify-between text-sm text-muted-foreground">
        <span>{list.data?.total ?? 0} {list.data?.total === 1 ? "person" : "people"}</span>
        {pages > 1 && (
          <span className="flex items-center gap-2">
            <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
            Page {page} of {pages}
            <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</Button>
          </span>
        )}
      </div>

      {openId && <Profile key={openId} id={openId} onOpen={setOpenId} onClose={() => setOpenId(null)} />}
      {dialog === "add" && <PersonForm person={null} groupIds={[]} onClose={(id) => { setDialog(null); if (id) setOpenId(id); }} />}
      {dialog === "import" && <ImportDialog onClose={() => setDialog(null)} />}
      {dialog === "groups" && <GroupsDialog groups={groups.data ?? []} onClose={() => setDialog(null)} />}
    </AppLayout>
  );
}
