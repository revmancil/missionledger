import { useState } from "react";
import { Pager, usePaged } from "@/components/Pager";
import { AppLayout } from "@/components/layout/AppLayout";
import { useVendors, useCreateVendor, useUpdateVendor, useDeleteVendor } from "@/hooks/use-vendors";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Plus, Trash2, Pencil, Search, Building2 } from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { formatDate } from "@/lib/utils";
import { useEntitlements } from "@/hooks/use-entitlements";
import { authJsonFetch, readJsonSafe } from "@/lib/auth-fetch";
import { W9Dialog, useW9Status } from "@/components/vendors/W9Dialog";
import { Select1099, use1099Settings } from "@/components/vendors/Vendor1099";

function TaxIdCell({ vendor, canView }: { vendor: any; canView: boolean }) {
  const [value, setValue] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  if (!vendor.hasTaxId) return <>—</>;
  if (!canView) return <span title="Only people with finance access can see tax IDs">On file</span>;

  async function reveal() {
    setLoading(true);
    try {
      const res = await authJsonFetch(`/api/vendors/${vendor.id}/tax-id`);
      const data = await readJsonSafe<{ value?: string; error?: string; message?: string }>(res);
      if (!res.ok || !data?.value) throw new Error(data?.message || data?.error || "Could not load the tax ID");
      setValue(data.value);
    } catch (err: any) {
      toast.error(err.message || "Could not load the tax ID");
    } finally {
      setLoading(false);
    }
  }

  return (
    <span className="inline-flex items-center gap-2">
      <span className="tabular-nums">{value ?? vendor.taxIdMasked ?? "••••"}</span>
      <button
        type="button"
        className="text-xs text-primary underline underline-offset-2 disabled:opacity-50"
        disabled={loading}
        onClick={() => (value ? setValue(null) : void reveal())}
      >
        {value ? "Hide" : loading ? "Loading…" : "Show"}
      </button>
    </span>
  );
}

export default function VendorsPage() {
  const { data: vendors = [], isLoading } = useVendors();
  const createVendor = useCreateVendor();
  const updateVendor = useUpdateVendor();
  const deleteVendor = useDeleteVendor();
  const { financeAccess, enterprise } = useEntitlements();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<any | null>(null);
  const [viewingId, setViewingId] = useState<string | null>(null);
  const saving = createVendor.isPending || updateVendor.isPending;
  const [search, setSearch] = useState("");
  const [w9VendorId, setW9VendorId] = useState<string | null>(null);
  const w9Status = useW9Status(financeAccess);
  const w9ByVendor = new Map((w9Status.data ?? []).map((w9) => [w9.vendorId, w9]));
  // Enterprise organizations see the column; so does anyone who already has W-9s stored.
  const showW9s = financeAccess && w9Status.isSuccess && (enterprise || w9ByVendor.size > 0);
  const settings1099 = use1099Settings(financeAccess && enterprise);
  const show1099 = financeAccess && enterprise && settings1099.isSuccess;
  const columns = 6 + (showW9s ? 1 : 0) + (show1099 ? 1 : 0);
  const viewing = (vendors as any[]).find((v) => v.id === viewingId) ?? null;

  const filtered = (vendors as any[]).filter((v) =>
    v.name.toLowerCase().includes(search.toLowerCase()) ||
    (v.email && v.email.toLowerCase().includes(search.toLowerCase()))
  );

  const closeForm = () => {
    setOpen(false);
    setEditing(null);
  };

  const paged = usePaged(filtered, 200, search);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const data = {
      name: fd.get("name") as string,
      email: (fd.get("email") as string) || undefined,
      phone: (fd.get("phone") as string) || undefined,
      address: (fd.get("address") as string) || undefined,
      // Left blank, the tax ID on file is kept.
      taxId: (fd.get("taxId") as string) || undefined,
    };
    try {
      if (editing) {
        await updateVendor.mutateAsync({ id: editing.id, data: { ...data, isActive: editing.isActive } });
      } else {
        await createVendor.mutateAsync({ data });
      }
      toast.success(editing ? "Vendor updated" : "Vendor added successfully");
      closeForm();
    } catch (err: any) {
      toast.error(err?.data?.error || err.message || "Could not save the vendor");
    }
  };

  return (
    <AppLayout title="Vendors">
      <div className="flex flex-col sm:flex-row justify-between gap-4 mb-6">
        <div className="relative w-full max-w-sm">
          <Search className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input placeholder="Search vendors..." className="pl-9 bg-card" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <Dialog open={open} onOpenChange={(next) => (next ? setOpen(true) : closeForm())}>
          <DialogTrigger asChild>
            <Button className="shadow-md shadow-primary/20"><Plus className="w-4 h-4 mr-2" /> Add Vendor</Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-[480px]">
            <DialogHeader><DialogTitle>{editing ? "Edit Vendor" : "Add New Vendor"}</DialogTitle></DialogHeader>
            <form key={editing?.id ?? "new"} onSubmit={handleSubmit} className="space-y-4 pt-4">
              <div className="space-y-1">
                <label className="text-sm font-medium">Vendor Name</label>
                <Input name="name" required defaultValue={editing?.name ?? ""} />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1">
                  <label className="text-sm font-medium">Email</label>
                  <Input name="email" type="email" defaultValue={editing?.email ?? ""} />
                </div>
                <div className="space-y-1">
                  <label className="text-sm font-medium">Phone</label>
                  <Input name="phone" defaultValue={editing?.phone ?? ""} />
                </div>
              </div>
              <div className="space-y-1">
                <label className="text-sm font-medium">Address</label>
                <Input name="address" placeholder="Street, city, state ZIP" defaultValue={editing?.address ?? ""} />
              </div>
              {financeAccess && (
                <div className="space-y-1">
                  <label className="text-sm font-medium">Tax ID / EIN</label>
                  <Input name="taxId" autoComplete="off" placeholder={editing?.hasTaxId ? "Leave blank to keep the one on file" : undefined} />
                </div>
              )}
              <div className="flex justify-end pt-2">
                <Button type="submit" disabled={saving}>
                  {saving ? "Saving..." : editing ? "Save Changes" : "Add Vendor"}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      </div>

      <div className="bg-card rounded-xl border border-border shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
        <Table>
          <TableHeader className="bg-muted/50">
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Email</TableHead>
              <TableHead>Phone</TableHead>
              <TableHead>Tax ID</TableHead>
              {showW9s && <TableHead>W-9</TableHead>}
              {show1099 && <TableHead>1099</TableHead>}
              <TableHead>Status</TableHead>
              <TableHead className="w-[80px]"></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow><TableCell colSpan={columns} className="text-center py-8 text-muted-foreground">Loading vendors...</TableCell></TableRow>
            ) : filtered.length === 0 ? (
              <TableRow>
                <TableCell colSpan={columns} className="text-center py-12">
                  <Building2 className="w-10 h-10 mx-auto text-muted-foreground/30 mb-3" />
                  <p className="text-muted-foreground">No vendors found. Add your first vendor to get started.</p>
                </TableCell>
              </TableRow>
            ) : paged.visible.map((vendor: any) => (
              <TableRow
                key={vendor.id}
                className="cursor-pointer"
                onClick={(e) => {
                  // Buttons and menus in the row keep doing their own job.
                  if (!(e.target as HTMLElement).closest("button, select")) setViewingId(vendor.id);
                }}
              >
                <TableCell className="font-medium">
                  <button type="button" className="text-left hover:underline underline-offset-2" onClick={() => setViewingId(vendor.id)}>
                    {vendor.name}
                  </button>
                </TableCell>
                <TableCell className="text-muted-foreground">{vendor.email || "—"}</TableCell>
                <TableCell className="text-muted-foreground">{vendor.phone || "—"}</TableCell>
                <TableCell className="text-muted-foreground"><TaxIdCell vendor={vendor} canView={financeAccess} /></TableCell>
                {showW9s && (
                  <TableCell>
                    {w9ByVendor.has(vendor.id) ? (
                      <button
                        type="button"
                        onClick={() => setW9VendorId(vendor.id)}
                        className="inline-flex items-center rounded-md bg-emerald-100 px-2 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-200"
                        aria-label={`View W-9 for ${vendor.name}`}
                      >
                        On file
                      </button>
                    ) : enterprise ? (
                      <button
                        type="button"
                        onClick={() => setW9VendorId(vendor.id)}
                        className="text-xs font-medium text-primary underline underline-offset-2"
                        aria-label={`Add W-9 for ${vendor.name}`}
                      >
                        Add W-9
                      </button>
                    ) : "—"}
                  </TableCell>
                )}
                {show1099 && (
                  <TableCell>
                    <Select1099 vendor={vendor} value={settings1099.data!.get(vendor.id) ?? "AUTO"} />
                  </TableCell>
                )}
                <TableCell>
                  <span className={`inline-flex items-center px-2 py-1 rounded-md text-xs font-medium ${vendor.isActive ? "bg-emerald-100 text-emerald-700" : "bg-muted text-muted-foreground"}`}>
                    {vendor.isActive ? "Active" : "Inactive"}
                  </span>
                </TableCell>
                <TableCell>
                  <Button variant="ghost" size="icon" aria-label={`Delete ${vendor.name}`} className="h-8 w-8 text-destructive hover:bg-destructive/10"
                    onClick={() => {
                      if (!confirm("Delete this vendor?")) return;
                      deleteVendor.mutate({ id: vendor.id }, {
                        onError: (err: any) => toast.error(err?.data?.error || "Could not delete the vendor"),
                      });
                    }}>
                    <Trash2 className="w-4 h-4" />
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        </div>
        <Pager paged={paged} />
      </div>
      {show1099 && (
        <p className="mt-3 text-xs text-muted-foreground">
          "Automatic" decides from what you paid and the W-9, so corporations are left off. Choose "No 1099" for
          employees and anyone else who shouldn't get one.
        </p>
      )}

      <Dialog open={Boolean(viewing)} onOpenChange={(next) => { if (!next) setViewingId(null); }}>
        <DialogContent className="sm:max-w-[480px]">
          {viewing && (
            <>
              <DialogHeader><DialogTitle>{viewing.name}</DialogTitle></DialogHeader>
              <dl className="grid grid-cols-[7rem_1fr] gap-x-4 gap-y-3 pt-4 text-sm break-words">
                <dt className="text-muted-foreground">Address</dt>
                <dd>{viewing.address || "Not on file"}</dd>
                <dt className="text-muted-foreground">Phone</dt>
                <dd>{viewing.phone || "Not on file"}</dd>
                <dt className="text-muted-foreground">Email</dt>
                <dd>{viewing.email || "Not on file"}</dd>
                <dt className="text-muted-foreground">Tax ID / EIN</dt>
                <dd>{viewing.hasTaxId ? <TaxIdCell key={viewing.id} vendor={viewing} canView={financeAccess} /> : "Not on file"}</dd>
                {showW9s && (
                  <>
                    <dt className="text-muted-foreground">W-9</dt>
                    <dd>
                      {w9ByVendor.has(viewing.id) || enterprise ? (
                        <button
                          type="button"
                          className="text-primary underline underline-offset-2"
                          onClick={() => { setViewingId(null); setW9VendorId(viewing.id); }}
                        >
                          {w9ByVendor.has(viewing.id) ? "On file (view)" : "Add W-9"}
                        </button>
                      ) : "Not on file"}
                    </dd>
                  </>
                )}
                {show1099 && (
                  <>
                    <dt className="text-muted-foreground">1099</dt>
                    <dd>
                      <Select1099 key={viewing.id} vendor={viewing} value={settings1099.data!.get(viewing.id) ?? "AUTO"} />
                    </dd>
                  </>
                )}
                <dt className="text-muted-foreground">Status</dt>
                <dd>{viewing.isActive ? "Active" : "Inactive"}</dd>
                <dt className="text-muted-foreground">Added</dt>
                <dd>{formatDate(viewing.createdAt)}</dd>
              </dl>
              <div className="flex justify-end pt-4">
                <Button onClick={() => { setViewingId(null); setEditing(viewing); setOpen(true); }}>
                  <Pencil className="w-4 h-4 mr-2" /> Edit
                </Button>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>

      <W9Dialog
        key={w9VendorId ?? "closed"}
        vendor={(vendors as any[]).find((v) => v.id === w9VendorId) ?? null}
        canAdd={enterprise}
        onClose={() => setW9VendorId(null)}
      />
    </AppLayout>
  );
}
