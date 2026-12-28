import { useEffect, useState, type FormEvent } from "react";
import { Link } from "wouter";
import { AppLayout } from "@/components/layout/AppLayout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "sonner";
import { Copy, KeyRound, Mail, RefreshCw } from "lucide-react";
import { authJsonFetch, readJsonSafe } from "@/lib/auth-fetch";
import { apiUrl } from "@/lib/api-base";
import { useEntitlements } from "@/hooks/use-entitlements";

/** Easy to read aloud or text to someone: no 0/O, 1/l/I. */
function generateTemporaryPassword(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const limit = 256 - (256 % alphabet.length);
  let out = "";
  while (out.length < 12) {
    for (const byte of crypto.getRandomValues(new Uint8Array(24))) {
      if (byte < limit && out.length < 12) out += alphabet[byte % alphabet.length];
    }
  }
  return out;
}

function hasDeliverableEmail(email: string): boolean {
  const e = String(email ?? "").trim();
  return e.includes("@") && !e.endsWith("@local.missionledger");
}

type UiRole = "PRIMARY_ADMIN" | "ADMIN" | "USER" | "BOARD" | "PASTOR";

type ManagedUser = {
  id: string;
  userId: string;
  name: string | null;
  email: string;
  role: string;
  uiRole: UiRole;
  isPrimaryAdmin: boolean;
  financeAccess: boolean;
  memberAccess: boolean;
  pastoralAccess: boolean;
  isActive: boolean;
  mustChangePassword?: boolean;
};

const ROLE_OPTIONS: UiRole[] = ["PRIMARY_ADMIN", "ADMIN", "PASTOR", "USER", "BOARD"];

type CompanyFormState = {
  name: string;
  dba: string | null;
  ein: string;
  address: string | null;
  phone: string | null;
  email: string | null;
  companyCode: string;
  donationsEnabled: boolean;
  zeffyFormUrl: string;
  /** Write-only: never populated from the API. Blank means "leave the stored secret unchanged". */
  zeffyWebhookSecret: string;
  /** Whether a secret is already stored (the value itself is never returned by the API). */
  hasZeffyWebhookSecret: boolean;
};

export default function AdminUsersPage() {
  const [companyInfo, setCompanyInfo] = useState<{ companyId: string; companyCode: string; companyName: string; isPrimaryAdmin?: boolean; myId?: string } | null>(null);
  const [resetTarget, setResetTarget] = useState<ManagedUser | null>(null);
  const [tempPassword, setTempPassword] = useState("");
  const [resetSaving, setResetSaving] = useState(false);
  const [resetDone, setResetDone] = useState(false);
  const [companyForm, setCompanyForm] = useState<CompanyFormState | null>(null);
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [companySaving, setCompanySaving] = useState(false);
  const [form, setForm] = useState({ name: "", userId: "", email: "", password: "", role: "USER" as UiRole });
  const [welcomeSendingId, setWelcomeSendingId] = useState<string | null>(null);
  const [financeSavingId, setFinanceSavingId] = useState<string | null>(null);
  const { enterprise } = useEntitlements();
  const [transferTarget, setTransferTarget] = useState<ManagedUser | null>(null);
  const [transferPassword, setTransferPassword] = useState("");
  const [transferring, setTransferring] = useState(false);

  async function load() {
    setLoading(true);
    try {
      const [meRes, usersRes, companyRes] = await Promise.all([
        authJsonFetch("api/users/me"),
        authJsonFetch("api/users"),
        authJsonFetch("api/companies"),
      ]);
      const me = await readJsonSafe<any>(meRes);
      if (!meRes.ok) throw new Error(me?.error ?? "Failed to load company profile");
      const list = await readJsonSafe<any>(usersRes);
      if (!usersRes.ok) throw new Error(list?.error ?? "Failed to load users");
      setCompanyInfo({
        companyId: me?.companyId ?? "",
        companyCode: me?.companyCode ?? "",
        companyName: me?.companyName ?? "",
        isPrimaryAdmin: !!me?.isPrimaryAdmin,
        myId: me?.id ?? "",
      });
      setUsers(Array.isArray(list) ? list : []);

      if (companyRes.ok) {
        const c = await readJsonSafe<any>(companyRes);
        setCompanyForm({
          name: c?.name ?? "",
          dba: c?.dba ?? null,
          ein: c?.ein ?? "",
          address: c?.address ?? null,
          phone: c?.phone ?? null,
          email: c?.email ?? null,
          companyCode: c?.companyCode ?? "",
          donationsEnabled: !!c?.donationsEnabled,
          zeffyFormUrl: c?.zeffyFormUrl ?? "",
          zeffyWebhookSecret: "",
          hasZeffyWebhookSecret: !!c?.hasZeffyWebhookSecret,
        });
      } else {
        setCompanyForm(null);
      }
    } catch (err: any) {
      toast.error(err.message || "Failed to load user admin data");
    } finally {
      setLoading(false);
    }
  }

  async function saveCompanySettings() {
    if (!companyForm) return;
    setCompanySaving(true);
    try {
      const res = await authJsonFetch("api/companies", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: companyForm.name,
          dba: companyForm.dba,
          ein: companyForm.ein,
          address: companyForm.address,
          phone: companyForm.phone,
          email: companyForm.email,
          donationsEnabled: companyForm.donationsEnabled,
          zeffyFormUrl: companyForm.zeffyFormUrl.trim() || null,
          // Only send when the admin actually typed a value; blank keeps the existing
          // secret so saving unrelated settings cannot wipe it.
          ...(companyForm.zeffyWebhookSecret.trim()
            ? { zeffyWebhookSecret: companyForm.zeffyWebhookSecret.trim() }
            : {}),
        }),
      });
      const data = await readJsonSafe<any>(res);
      if (!res.ok) throw new Error(data?.error ?? "Failed to save company settings");
      toast.success("Donation settings saved.");
      await load();
    } catch (err: any) {
      toast.error(err.message || "Failed to save company settings");
    } finally {
      setCompanySaving(false);
    }
  }

  useEffect(() => { load(); }, []);

  async function createUser() {
    if (!form.userId || !form.password) {
      toast.error("User ID and password are required.");
      return;
    }
    setSaving(true);
    try {
      const res = await authJsonFetch("api/users", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(companyInfo?.companyId ? { "x-company-id-expected": companyInfo.companyId } : {}),
        },
        body: JSON.stringify(form),
      });
      const data = await readJsonSafe<any>(res);
      if (!res.ok) throw new Error(data?.error ?? "Failed to create user");
      toast.success("User created.");
      setForm({ name: "", userId: "", email: "", password: "", role: "USER" });
      await load();
    } catch (err: any) {
      toast.error(err.message || "Failed to create user");
    } finally {
      setSaving(false);
    }
  }

  async function updateUserRole(id: string, role: UiRole) {
    const res = await authJsonFetch(`api/users/${id}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        ...(companyInfo?.companyId ? { "x-company-id-expected": companyInfo.companyId } : {}),
      },
      body: JSON.stringify({ role }),
    });
    const data = await readJsonSafe<any>(res);
    if (!res.ok) throw new Error(data?.error ?? "Failed to update user");
  }

  async function setMemberPermission(u: ManagedUser, permission: "member" | "pastoral", enabled: boolean) {
    setFinanceSavingId(u.id);
    try {
      const res = await authJsonFetch(`api/users/${u.id}/member-permissions`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          ...(companyInfo?.companyId ? { "x-company-id-expected": companyInfo.companyId } : {}),
        },
        body: JSON.stringify({ permission, enabled }),
      });
      const data = await readJsonSafe<any>(res);
      if (!res.ok) throw new Error(data?.error ?? "Failed to update access");
      toast.success("Access updated.");
      await load();
    } catch (err: any) {
      toast.error(err.message || "Failed to update access");
    } finally {
      setFinanceSavingId(null);
    }
  }

  async function setFinanceAccess(u: ManagedUser, enabled: boolean) {
    setFinanceSavingId(u.id);
    try {
      const res = await authJsonFetch(`api/users/${u.id}/finance-access`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          ...(companyInfo?.companyId ? { "x-company-id-expected": companyInfo.companyId } : {}),
        },
        body: JSON.stringify({ enabled }),
      });
      const data = await readJsonSafe<any>(res);
      if (!res.ok) throw new Error(data?.error ?? "Failed to update finance access");
      toast.success(enabled ? `${u.name || u.email} now has finance access.` : `Finance access removed from ${u.name || u.email}.`);
      await load();
    } catch (err: any) {
      toast.error(err.message || "Failed to update finance access");
    } finally {
      setFinanceSavingId(null);
    }
  }

  async function deleteUser(id: string) {
    const res = await authJsonFetch(`api/users/${id}`, {
      method: "DELETE",
      headers: {
        ...(companyInfo?.companyId ? { "x-company-id-expected": companyInfo.companyId } : {}),
      },
    });
    const data = await readJsonSafe<any>(res);
    if (!res.ok) throw new Error(data?.error ?? "Failed to delete user");
  }

  async function sendWelcomeEmail(userId: string) {
    setWelcomeSendingId(userId);
    try {
      const res = await authJsonFetch(`api/users/${userId}/send-welcome-email`, {
        method: "POST",
        headers: {
          ...(companyInfo?.companyId ? { "x-company-id-expected": companyInfo.companyId } : {}),
        },
      });
      const data = await readJsonSafe<any>(res);
      if (!res.ok) {
        const parts = [data?.error, data?.detail].filter(Boolean);
        throw new Error(parts.length ? parts.join(": ") : "Failed to send email");
      }
      toast.success(data?.message ?? "Welcome email sent.");
    } catch (err: any) {
      toast.error(err.message || "Failed to send welcome email");
    } finally {
      setWelcomeSendingId(null);
    }
  }

  async function makePrimary(id: string, currentPassword: string) {
    const res = await authJsonFetch(`api/users/${id}/make-primary`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(companyInfo?.companyId ? { "x-company-id-expected": companyInfo.companyId } : {}),
      },
      body: JSON.stringify({ currentPassword }),
    });
    const data = await readJsonSafe<any>(res);
    if (!res.ok) throw new Error(data?.error ?? "Failed to set new Primary Admin");
  }

  async function confirmTransfer(e: FormEvent) {
    e.preventDefault();
    if (!transferTarget) return;
    setTransferring(true);
    try {
      await makePrimary(transferTarget.id, transferPassword);
      toast.success(`${transferTarget.name || transferTarget.email} is now a Primary Admin. Your role is now Admin.`);
      setTransferTarget(null);
      setTransferPassword("");
      await load();
    } catch (err: any) {
      toast.error(err.message || "Failed to transfer ownership");
    } finally {
      setTransferring(false);
    }
  }

  function openReset(u: ManagedUser) {
    setTempPassword(generateTemporaryPassword());
    setResetDone(false);
    setResetTarget(u);
  }

  function closeReset() {
    setResetTarget(null);
    setTempPassword("");
    setResetDone(false);
  }

  async function confirmReset(e: FormEvent) {
    e.preventDefault();
    if (!resetTarget) return;
    if (tempPassword.length < 8) {
      toast.error("The temporary password must be at least 8 characters.");
      return;
    }
    setResetSaving(true);
    try {
      const res = await authJsonFetch(`api/users/${resetTarget.id}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          ...(companyInfo?.companyId ? { "x-company-id-expected": companyInfo.companyId } : {}),
        },
        body: JSON.stringify({ password: tempPassword }),
      });
      const data = await readJsonSafe<any>(res);
      if (!res.ok) throw new Error(data?.error ?? "Failed to reset password");
      setResetDone(true);
      setUsers((list) => list.map((u) => (u.id === resetTarget.id ? { ...u, mustChangePassword: true } : u)));
    } catch (err: any) {
      toast.error(err.message || "Failed to reset password");
    } finally {
      setResetSaving(false);
    }
  }

  async function copyTempPassword() {
    try {
      await navigator.clipboard.writeText(tempPassword);
      toast.success("Temporary password copied.");
    } catch {
      toast.error("Couldn't copy. Select the password and copy it yourself.");
    }
  }

  // Only a Primary Admin can grant Primary Admin; do not offer the option to anyone else.
  const canGrantPrimary = !!companyInfo?.isPrimaryAdmin;
  const roleOptionsFor = (u?: ManagedUser) =>
    canGrantPrimary || u?.isPrimaryAdmin ? ROLE_OPTIONS : ROLE_OPTIONS.filter((r) => r !== "PRIMARY_ADMIN");
  const primaryCount = users.filter((u) => u.isPrimaryAdmin).length;

  return (
    <AppLayout title="Admin Users">
      <div className="space-y-6 max-w-5xl">
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <h2 className="text-lg font-semibold">Company Information</h2>
            <Button asChild variant="outline" size="sm" className="shrink-0 w-fit">
              <Link href="/donor-giving">Donor Giving</Link>
            </Button>
          </div>
          {companyInfo ? (
            <div className="mt-2 grid grid-cols-1 md:grid-cols-3 gap-3 text-sm">
              <div><span className="text-muted-foreground">Company Name:</span> {companyInfo.companyName}</div>
              <div><span className="text-muted-foreground">Company Code:</span> {companyInfo.companyCode}</div>
              <div><span className="text-muted-foreground">Company ID:</span> <code>{companyInfo.companyId}</code></div>
            </div>
          ) : <p className="text-sm text-muted-foreground">Loading...</p>}
        </div>

        {companyForm && (
          <div className="border rounded-xl p-5 space-y-4 bg-card">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="font-semibold text-base">Online Donations</h3>
                <p className="text-sm text-muted-foreground">Accept donations online through Zeffy (free for nonprofits)</p>
              </div>
              <Switch
                checked={companyForm.donationsEnabled ?? false}
                onCheckedChange={(val) => {
                  setCompanyForm((f) => {
                    if (!f) return f;
                    if (val && !f.zeffyFormUrl) {
                      window.open("https://zeffy.com", "_blank");
                    }
                    return { ...f, donationsEnabled: val };
                  });
                }}
              />
            </div>

            {companyForm.donationsEnabled && (
              <div className="space-y-3 pt-2 border-t">
                <div>
                  <label className="text-sm font-medium">Zeffy Form URL</label>
                  <p className="text-xs text-muted-foreground mb-1">
                    Paste your Zeffy donation form URL here.{" "}
                    <a
                      href="https://zeffy.com"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline text-primary"
                    >
                      Create one at zeffy.com →
                    </a>
                  </p>
                  <Input
                    placeholder="https://www.zeffy.com/donation-form/your-form-id"
                    value={companyForm.zeffyFormUrl ?? ""}
                    onChange={(e) => setCompanyForm((f) => (f ? { ...f, zeffyFormUrl: e.target.value } : f))}
                  />
                </div>

                <div>
                  <label className="text-sm font-medium">Zeffy Webhook Signing Secret</label>
                  <p className="text-xs text-muted-foreground mb-1">
                    Required to accept Zeffy donations. In Zeffy open{" "}
                    <strong>Settings → Integrations → Webhook</strong> and copy the signing secret
                    (starts with <code>whsec_</code>). We verify it so nobody can post fake
                    donations to your books. Leave blank to keep the current secret.
                  </p>
                  <Input
                    type="password"
                    autoComplete="off"
                    placeholder={
                      companyForm.hasZeffyWebhookSecret
                        ? "•••••••• configured — type only to replace"
                        : "whsec_..."
                    }
                    value={companyForm.zeffyWebhookSecret}
                    onChange={(e) =>
                      setCompanyForm((f) => (f ? { ...f, zeffyWebhookSecret: e.target.value } : f))
                    }
                  />
                  <p className="text-xs mt-1">
                    {companyForm.hasZeffyWebhookSecret ? (
                      <span className="text-emerald-600">
                        Signature verification is active.
                      </span>
                    ) : (
                      <span className="text-amber-600">
                        Not configured — Zeffy donations will be rejected until you save a secret.
                      </span>
                    )}
                  </p>
                </div>

                <div className="bg-muted/40 rounded-lg p-3 space-y-1">
                  <p className="text-xs font-medium">Your public giving page:</p>
                  <div className="flex items-center gap-2">
                    <code className="text-xs bg-white border rounded px-2 py-1 flex-1 truncate">
                      {typeof window !== "undefined"
                        ? `${window.location.origin}${import.meta.env.BASE_URL.replace(/\/$/, "")}/give?org=${companyForm.companyCode}`
                        : ""}
                    </code>
                    <Button
                      size="sm"
                      variant="outline"
                      className="shrink-0"
                      type="button"
                      onClick={() =>
                        navigator.clipboard.writeText(
                          `${window.location.origin}${import.meta.env.BASE_URL.replace(/\/$/, "")}/give?org=${companyForm.companyCode}`,
                        )
                      }
                    >
                      Copy
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="shrink-0"
                      type="button"
                      onClick={() =>
                        window.open(
                          `${window.location.origin}${import.meta.env.BASE_URL.replace(/\/$/, "")}/give?org=${encodeURIComponent(companyForm.companyCode)}`,
                          "_blank",
                        )
                      }
                    >
                      Preview
                    </Button>
                  </div>
                  <p className="text-xs text-muted-foreground pt-1">
                    Zeffy webhook URL (add in Zeffy → Settings → Integrations, then save the signing
                    secret above):
                  </p>
                  <div className="flex items-center gap-2">
                    <code className="text-xs bg-white border rounded px-2 py-1 flex-1 truncate">
                      {`${apiUrl("/api/zeffy/webhook")}?org=${encodeURIComponent(companyForm.companyCode)}`}
                    </code>
                    <Button
                      size="sm"
                      variant="outline"
                      className="shrink-0"
                      type="button"
                      onClick={() =>
                        navigator.clipboard.writeText(
                          `${apiUrl("/api/zeffy/webhook")}?org=${encodeURIComponent(companyForm.companyCode)}`,
                        )
                      }
                    >
                      Copy
                    </Button>
                  </div>
                </div>

              </div>
            )}

            <Button type="button" onClick={saveCompanySettings} disabled={companySaving} className="mt-2">
              {companySaving ? "Saving…" : "Save donation settings"}
            </Button>
          </div>
        )}

        {!loading && canGrantPrimary && primaryCount === 1 && (
          <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950/30 dark:text-amber-200">
            <strong>You are the only Primary Admin.</strong> If you become unavailable, nobody else can manage ownership
            of this organization. Add a second Primary Admin (a trusted board member or pastor) by setting their role
            to <em>Primary Admin</em> below, so the organization can never be locked out. To hand the organization over
            completely, use <em>Transfer ownership</em> on their row.
          </div>
        )}

        <div className="rounded-xl border border-border bg-card p-4 space-y-3">
          <h3 className="font-semibold">Add User</h3>
          <div className="grid grid-cols-1 md:grid-cols-5 gap-2">
            <Input placeholder="Name" value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} />
            <Input placeholder="User ID (login)" value={form.userId} onChange={(e) => setForm((p) => ({ ...p, userId: e.target.value }))} />
            <Input placeholder="Email" type="email" value={form.email} onChange={(e) => setForm((p) => ({ ...p, email: e.target.value }))} />
            <Input placeholder="Temporary Password" type="password" value={form.password} onChange={(e) => setForm((p) => ({ ...p, password: e.target.value }))} />
            <select className="h-10 rounded-md border border-input bg-background px-3 text-sm" value={form.role} onChange={(e) => setForm((p) => ({ ...p, role: e.target.value as UiRole }))}>
              {roleOptionsFor().map((r) => <option key={r} value={r}>{r.replace("_", " ")}</option>)}
            </select>
          </div>
          <div className="flex flex-col gap-1">
            <Button onClick={createUser} disabled={saving}>{saving ? "Saving..." : "Create User"}</Button>
            <p className="text-xs text-muted-foreground max-w-xl">
              They'll be asked to choose their own password the first time they sign in. After creating a user, you can resend the welcome email from the list below if they did not receive it (requires a real email, not the placeholder @local.missionledger).
            </p>
          </div>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <h3 className="font-semibold">Users</h3>
          <p className="text-xs text-muted-foreground mt-1 mb-3">
            <strong>Finance access</strong> lets a person see tax IDs, W-9s and payroll. Primary Admins always have it,
            Board members never do, and only a Primary Admin can change it.
          </p>
          {enterprise && (
            <p className="text-xs text-muted-foreground -mt-2 mb-3">
              <strong>Member access</strong> opens member records. <strong>Pastoral notes</strong> are private: switch them
              on only for the people who should read them, including yourself. Without finance access, a person sees
              giving amounts but not who gave.
            </p>
          )}
          {loading ? (
            <p className="text-sm text-muted-foreground">Loading users...</p>
          ) : (
            <div className="space-y-2">
              {users.map((u) => (
                <div key={u.id} className="border border-border rounded-lg p-3 flex flex-col md:flex-row md:items-center gap-2 md:gap-4">
                  <div className="flex-1">
                    <div className="font-medium">{u.name || u.email}</div>
                    <div className="text-xs text-muted-foreground">User ID: {u.userId}</div>
                    <div className="text-xs text-muted-foreground">{u.email}</div>
                    {u.mustChangePassword && (
                      <span className="mt-1 inline-flex rounded-md bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800">
                        Temporary password
                      </span>
                    )}
                  </div>
                  <div className="text-xs md:w-36">{u.isPrimaryAdmin ? "PRIMARY ADMIN" : u.uiRole}</div>
                  {u.uiRole !== "BOARD" || u.isPrimaryAdmin ? (
                    <div className="flex flex-col gap-1 md:w-36">
                      <label className="flex items-center gap-2 text-xs">
                        <Switch
                          checked={u.financeAccess}
                          disabled={!canGrantPrimary || u.isPrimaryAdmin || financeSavingId === u.id}
                          onCheckedChange={(val) => void setFinanceAccess(u, val)}
                          aria-label={`Finance access for ${u.name || u.email}`}
                        />
                        Finance access
                      </label>
                      {enterprise && (
                        <>
                          <label className="flex items-center gap-2 text-xs">
                            <Switch
                              checked={u.memberAccess}
                              disabled={!canGrantPrimary || u.isPrimaryAdmin || financeSavingId === u.id}
                              onCheckedChange={(val) => void setMemberPermission(u, "member", val)}
                              aria-label={`Member access for ${u.name || u.email}`}
                            />
                            Member access
                          </label>
                          <label className="flex items-center gap-2 text-xs">
                            <Switch
                              checked={u.pastoralAccess}
                              disabled={!canGrantPrimary || financeSavingId === u.id}
                              onCheckedChange={(val) => void setMemberPermission(u, "pastoral", val)}
                              aria-label={`Pastoral notes for ${u.name || u.email}`}
                            />
                            Pastoral notes
                          </label>
                        </>
                      )}
                    </div>
                  ) : (
                    <div className="md:w-36" />
                  )}
                  <div className="flex flex-wrap gap-2">
                    <select
                      className="h-8 rounded border border-input bg-background px-2 text-xs"
                      value={u.isPrimaryAdmin ? "PRIMARY_ADMIN" : u.uiRole}
                      onChange={async (e) => {
                        try {
                          const nextRole = e.target.value as UiRole;
                          await updateUserRole(u.id, nextRole);
                          toast.success("User updated.");
                          await load();
                        } catch (err: any) {
                          toast.error(err.message || "Failed to update user");
                        }
                      }}
                    >
                      {roleOptionsFor(u).map((r) => <option key={r} value={r}>{r.replace("_", " ")}</option>)}
                    </select>
                    {hasDeliverableEmail(u.email) && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="gap-1"
                        disabled={welcomeSendingId === u.id}
                        onClick={() => void sendWelcomeEmail(u.id)}
                        title="Send login instructions and app link"
                      >
                        <Mail className="h-3.5 w-3.5" />
                        {welcomeSendingId === u.id ? "Sending…" : "Welcome email"}
                      </Button>
                    )}
                    {u.isActive && u.id !== companyInfo?.myId && (canGrantPrimary || (!u.isPrimaryAdmin && !u.financeAccess)) && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="gap-1"
                        onClick={() => openReset(u)}
                        title="Give this user a temporary password"
                      >
                        <KeyRound className="h-3.5 w-3.5" />
                        Reset password
                      </Button>
                    )}
                    {canGrantPrimary && !u.isPrimaryAdmin && u.isActive && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => { setTransferPassword(""); setTransferTarget(u); }}
                        title="Make this user the Primary Admin and step down to Admin"
                      >
                        Transfer ownership
                      </Button>
                    )}
                    <Button
                      variant="destructive"
                      size="sm"
                      onClick={async () => {
                        if (!confirm(`Delete ${u.email}?`)) return;
                        try {
                          await deleteUser(u.id);
                          toast.success("User deleted.");
                          await load();
                        } catch (err: any) {
                          toast.error(err.message || "Failed to delete user");
                        }
                      }}
                    >
                      Delete
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <Dialog
        open={!!resetTarget}
        onOpenChange={(open) => {
          if (!open && !resetSaving) closeReset();
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {resetDone ? "Temporary password set" : `Reset password for ${resetTarget?.name || resetTarget?.email}`}
            </DialogTitle>
          </DialogHeader>
          {resetDone ? (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Give this to <strong>{resetTarget?.name || resetTarget?.email}</strong> along with their User ID
                (<strong>{resetTarget?.userId}</strong>). It won't be shown again after you close this.
              </p>
              <div className="flex items-center gap-2">
                <code className="flex-1 select-all break-all rounded-md border border-border bg-muted px-3 py-2 text-sm">
                  {tempPassword}
                </code>
                <Button type="button" variant="outline" size="sm" className="gap-1" onClick={() => void copyTempPassword()}>
                  <Copy className="h-3.5 w-3.5" /> Copy
                </Button>
              </div>
              <DialogFooter>
                <Button type="button" onClick={closeReset}>Done</Button>
              </DialogFooter>
            </div>
          ) : (
            <form onSubmit={confirmReset} className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Their current password will stop working and they'll be signed out. When they sign in with the
                temporary password, they'll be asked to choose their own.
              </p>
              <div className="space-y-2">
                <Label htmlFor="temp-password">Temporary password</Label>
                <div className="flex gap-2">
                  <Input
                    id="temp-password"
                    autoComplete="off"
                    spellCheck={false}
                    className="font-mono"
                    value={tempPassword}
                    onChange={(e) => setTempPassword(e.target.value)}
                    required
                    minLength={8}
                  />
                  <Button type="button" variant="outline" className="shrink-0 gap-1" onClick={() => setTempPassword(generateTemporaryPassword())}>
                    <RefreshCw className="h-3.5 w-3.5" /> New one
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">Use this one or type your own.</p>
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" disabled={resetSaving} onClick={closeReset}>Cancel</Button>
                <Button type="submit" disabled={resetSaving || tempPassword.length < 8}>
                  {resetSaving ? "Saving…" : "Reset password"}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!transferTarget}
        onOpenChange={(open) => {
          if (!open && !transferring) { setTransferTarget(null); setTransferPassword(""); }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Transfer Primary Admin ownership</DialogTitle>
          </DialogHeader>
          <form onSubmit={confirmTransfer} className="space-y-4">
            <p className="text-sm text-muted-foreground">
              <strong>{transferTarget?.name || transferTarget?.email}</strong> will become a Primary Admin of this
              organization, and you will become a regular Admin. Any other Primary Admins keep their access, and everyone
              involved is notified by email. To add a Primary Admin without stepping down, change their role to Primary
              Admin instead.
            </p>
            <div className="space-y-2">
              <Label htmlFor="transfer-password">Confirm with your password</Label>
              <Input
                id="transfer-password"
                type="password"
                autoComplete="current-password"
                value={transferPassword}
                onChange={(e) => setTransferPassword(e.target.value)}
                required
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={transferring} onClick={() => { setTransferTarget(null); setTransferPassword(""); }}>
                Cancel
              </Button>
              <Button type="submit" disabled={transferring || !transferPassword}>
                {transferring ? "Transferring…" : "Transfer ownership"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </AppLayout>
  );
}
