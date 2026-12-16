import React, { useState, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "wouter";
import { AdminLayout } from "@/components/admin/AdminLayout";
import { format } from "date-fns";
import {
  Building2, Users, AlertTriangle, CheckCircle2,
  Ban, Eye, EyeOff, RefreshCw, Search, ToggleLeft, ToggleRight,
  Wifi, WifiOff, CreditCard, ChevronDown, ChevronRight, X,
  TrendingUp, Activity, Lock, Wrench, Globe, KeyRound,
  MessageSquare, Send, Bell, Gift,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { apiUrl } from "@/lib/api-base";
import { MfaCard } from "./MfaCard";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

async function apiFetch(path: string, options?: RequestInit) {
  const res = await fetch(apiUrl(path), { credentials: "include", ...options });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || err.error || "Request failed");
  }
  return res.json();
}

type OrgStatus = "ACTIVE" | "MAINTENANCE" | "SUSPENDED";

type OrgRow = {
  id: string;
  name: string;
  companyCode: string;
  organizationType: string;
  isActive: boolean;
  maintenanceMode: boolean;
  status: OrgStatus;
  subscriptionStatus: string;
  stripeCustomerId?: string;
  ein?: string;
  email?: string;
  phone?: string;
  createdAt: string;
  userCount: number;
  dbHealth: { plaidActive: boolean; stripeActive: boolean };
  unreconciledAlert: boolean;
  lastReconciledAt?: string | null;
  isComped?: boolean;
  compedNote?: string | null;
  enterpriseOverride?: boolean;
};

type Stats = {
  totalOrgs: number;
  activeOrgs: number;
  suspendedOrgs: number;
  totalUsers: number;
  paidSubscriptions: number;
  trialOrgs: number;
  globalAlerts: number;
  globalMaintenanceMode: boolean;
};

// ── Status badge ───────────────────────────────────────────────────────────────
function StatusBadge({ status, subscriptionStatus, isComped }: { status: OrgStatus; subscriptionStatus: string; isComped?: boolean }) {
  if (status === "SUSPENDED") return (
    <span className="inline-flex items-center gap-1 text-xs font-bold px-2 py-0.5 rounded-full bg-red-900/60 text-red-400 border border-red-800">
      <Ban className="h-3 w-3" /> Suspended
    </span>
  );
  if (status === "MAINTENANCE") return (
    <span className="inline-flex items-center gap-1 text-xs font-bold px-2 py-0.5 rounded-full bg-amber-900/60 text-amber-400 border border-amber-800">
      <Wrench className="h-3 w-3" /> Maintenance
    </span>
  );
  if (isComped) return (
    <span className="inline-flex items-center gap-1 text-xs font-bold px-2 py-0.5 rounded-full bg-purple-900/60 text-purple-400 border border-purple-800">
      <Gift className="h-3 w-3" /> Comped
    </span>
  );
  const subColors: Record<string, string> = {
    ACTIVE: "bg-emerald-900/60 text-emerald-400 border-emerald-800",
    TRIAL:  "bg-blue-900/60 text-blue-400 border-blue-800",
    CANCELLED: "bg-slate-800 text-slate-500 border-slate-700",
    INACTIVE: "bg-amber-900/60 text-amber-400 border-amber-800",
  };
  return (
    <span className={cn("inline-flex items-center gap-1 text-xs font-bold px-2 py-0.5 rounded-full border", subColors[subscriptionStatus] ?? subColors.INACTIVE)}>
      <Activity className="h-3 w-3" /> {subscriptionStatus}
    </span>
  );
}

// ── DB Health dots ─────────────────────────────────────────────────────────────
function DbHealthIndicator({ plaidActive, stripeActive }: { plaidActive: boolean; stripeActive: boolean }) {
  return (
    <div className="flex items-center gap-2">
      <span title={plaidActive ? "Plaid linked" : "No Plaid link"} className="flex items-center gap-1 text-[11px] font-mono">
        {plaidActive ? <Wifi className="h-3.5 w-3.5 text-emerald-500" /> : <WifiOff className="h-3.5 w-3.5 text-slate-600" />}
      </span>
      <span title={stripeActive ? "Stripe active" : "No active Stripe subscription"} className="flex items-center gap-1">
        <CreditCard className={cn("h-3.5 w-3.5", stripeActive ? "text-emerald-500" : "text-slate-600")} />
      </span>
    </div>
  );
}

// ── Status Selector (portal-based, opens upward) ───────────────────────────────
function StatusSelector({ org, onUpdate }: { org: OrgRow; onUpdate: () => void }) {
  const [open, setOpen]       = useState(false);
  const [saving, setSaving]   = useState(false);
  const [menuStyle, setMenuStyle] = useState<React.CSSProperties>({});
  const btnRef = useRef<HTMLButtonElement>(null);

  function openMenu() {
    if (!btnRef.current) return;
    const rect = btnRef.current.getBoundingClientRect();
    const menuHeight = 120; // approx height of the 3-option menu
    const spaceBelow = window.innerHeight - rect.bottom;
    const openUpward = spaceBelow < menuHeight + 8;

    setMenuStyle({
      position: "fixed",
      width: 160,
      zIndex: 9999,
      right: window.innerWidth - rect.right,
      ...(openUpward
        ? { bottom: window.innerHeight - rect.top + 4 }
        : { top: rect.bottom + 4 }),
    });
    setOpen(true);
  }

  async function setStatus(newStatus: OrgStatus) {
    setOpen(false);
    setSaving(true);
    try {
      const body: any = {};
      if (newStatus === "SUSPENDED") { body.isActive = false; body.maintenanceMode = false; }
      else if (newStatus === "MAINTENANCE") { body.isActive = true; body.maintenanceMode = true; }
      else { body.isActive = true; body.maintenanceMode = false; }
      await apiFetch(`/api/master-admin/organizations/${org.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      onUpdate();
    } finally { setSaving(false); }
  }

  const options: { value: OrgStatus; label: string; icon: any; color: string }[] = [
    { value: "ACTIVE",      label: "Active",      icon: CheckCircle2, color: "text-emerald-400" },
    { value: "MAINTENANCE", label: "Maintenance",  icon: Wrench,       color: "text-amber-400" },
    { value: "SUSPENDED",   label: "Suspended",    icon: Ban,          color: "text-red-400" },
  ];

  return (
    <>
      <button
        ref={btnRef}
        onClick={openMenu}
        disabled={saving}
        className="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-300 border border-slate-700 transition-colors disabled:opacity-50"
      >
        {saving ? <RefreshCw className="h-3 w-3 animate-spin" /> : <ChevronDown className="h-3 w-3" />}
        Status
      </button>

      {open && createPortal(
        <>
          {/* Full-screen backdrop to catch outside clicks */}
          <div
            className="fixed inset-0"
            style={{ zIndex: 9998 }}
            onClick={() => setOpen(false)}
          />
          {/* Dropdown menu — rendered at body level, floats above everything */}
          <div
            style={menuStyle}
            className="bg-slate-800 border border-slate-700 rounded-xl shadow-2xl overflow-hidden"
          >
            {options.map(({ value, label, icon: Icon, color }) => (
              <button
                key={value}
                onClick={() => setStatus(value)}
                disabled={org.status === value}
                className={cn(
                  "w-full flex items-center gap-2 px-3 py-2.5 text-xs text-slate-300 hover:bg-slate-700 transition-colors",
                  org.status === value && "bg-slate-700 font-bold"
                )}
              >
                <Icon className={cn("h-3.5 w-3.5", color)} />
                {label}
                {org.status === value && <ChevronRight className="h-3 w-3 ml-auto text-slate-500" />}
              </button>
            ))}
          </div>
        </>,
        document.body
      )}
    </>
  );
}

// ── Org Detail Drawer ──────────────────────────────────────────────────────────
function OrgDetailDrawer({ org, onClose, onRefresh }: { org: OrgRow; onClose: () => void; onRefresh: () => void }) {
  const [detail, setDetail]             = useState<any>(null);
  const [impersonating, setImpersonating] = useState(false);
  const [resetUserId, setResetUserId]   = useState<string | null>(null);
  const [newPw, setNewPw]               = useState("");
  const [showNewPw, setShowNewPw]       = useState(false);
  const [resetting, setResetting]       = useState(false);
  const [resetMsg, setResetMsg]         = useState<{ ok: boolean; text: string } | null>(null);
  const [isComped, setIsComped]         = useState(org.isComped ?? false);
  const [compedNote, setCompedNote]     = useState(org.compedNote ?? "");
  const [compedNoteInput, setCompedNoteInput] = useState("");
  const [compedSaving, setCompedSaving] = useState(false);
  const [compedMsg, setCompedMsg]       = useState<{ ok: boolean; text: string } | null>(null);
  const [enterprise, setEnterprise]     = useState(org.enterpriseOverride ?? false);
  const [enterpriseSaving, setEnterpriseSaving] = useState(false);
  const [enterpriseError, setEnterpriseError]   = useState("");

  async function handleToggleEnterprise() {
    setEnterpriseSaving(true);
    setEnterpriseError("");
    try {
      await apiFetch(`/api/master-admin/organizations/${org.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enterpriseOverride: !enterprise }),
      });
      setEnterprise(!enterprise);
      onRefresh();
    } catch (e: any) {
      setEnterpriseError(e.message ?? "Failed to update Enterprise access.");
    } finally { setEnterpriseSaving(false); }
  }

  useEffect(() => {
    apiFetch(`/api/master-admin/organizations/${org.id}`).then(setDetail).catch(() => {});
  }, [org.id]);

  async function handleMarkComped() {
    setCompedSaving(true);
    setCompedMsg(null);
    try {
      await apiFetch(`/api/master-admin/organizations/${org.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isComped: true, compedNote: compedNoteInput }),
      });
      setIsComped(true);
      setCompedNote(compedNoteInput);
      setCompedNoteInput("");
      setCompedMsg({ ok: true, text: "Account marked as comped." });
      onRefresh();
    } catch (e: any) {
      setCompedMsg({ ok: false, text: e.message ?? "Failed to update comp status." });
    } finally { setCompedSaving(false); }
  }

  async function handleRemoveComp() {
    setCompedSaving(true);
    setCompedMsg(null);
    try {
      await apiFetch(`/api/master-admin/organizations/${org.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isComped: false, compedNote: "" }),
      });
      setIsComped(false);
      setCompedNote("");
      setCompedMsg({ ok: true, text: "Comp status removed." });
      onRefresh();
    } catch (e: any) {
      setCompedMsg({ ok: false, text: e.message ?? "Failed to remove comp status." });
    } finally { setCompedSaving(false); }
  }

  async function handleImpersonate() {
    setImpersonating(true);
    try {
      const data = await apiFetch(`/api/master-admin/impersonate/${org.id}`, { method: "POST" });
      if (data?.token) localStorage.setItem("ml_token", data.token);
      window.location.href = `${BASE}/dashboard`;
    } catch (e: any) {
      alert(e.message || "Impersonation failed");
      setImpersonating(false);
    }
  }

  function openReset(userId: string) {
    setResetUserId(userId);
    setNewPw("");
    setResetMsg(null);
    setShowNewPw(false);
  }

  async function handleResetPassword(e: React.FormEvent) {
    e.preventDefault();
    if (!resetUserId) return;
    setResetting(true);
    setResetMsg(null);
    try {
      const data = await apiFetch("/api/master-admin/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: resetUserId, newPassword: newPw }),
      });
      setResetMsg({ ok: true, text: data.message ?? "Password reset successfully." });
      setNewPw("");
      setResetUserId(null);
    } catch (err: any) {
      setResetMsg({ ok: false, text: err.message ?? "Failed to reset password." });
    } finally {
      setResetting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex">
      <div className="flex-1 bg-black/50" onClick={onClose} />
      {/* Panel — explicit h-screen so footer never falls off */}
      <div className="w-[500px] h-screen bg-slate-900 border-l border-slate-800 flex flex-col shadow-2xl">
        {/* Header */}
        <div className="shrink-0 flex items-center justify-between px-6 py-4 border-b border-slate-800">
          <div>
            <div className="font-bold text-white">{org.name}</div>
            <div className="text-xs font-mono text-slate-500 mt-0.5">{org.companyCode} · {org.organizationType}</div>
          </div>
          <button onClick={onClose} aria-label="Close" className="text-slate-500 hover:text-slate-300 transition-colors">
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body — scrollable */}
        <div className="flex-1 min-h-0 overflow-y-auto p-6 space-y-6">
          {/* Status cards */}
          <div className="grid grid-cols-2 gap-3">
            <div className="bg-slate-800/50 rounded-xl p-4 border border-slate-700">
              <p className="text-[10px] text-slate-500 uppercase tracking-wide mb-1">Status</p>
              <StatusBadge status={org.status} subscriptionStatus={org.subscriptionStatus} isComped={org.isComped} />
            </div>
            <div className="bg-slate-800/50 rounded-xl p-4 border border-slate-700">
              <p className="text-[10px] text-slate-500 uppercase tracking-wide mb-1">Subscription</p>
              <p className="text-sm text-slate-200 font-semibold">{org.subscriptionStatus}</p>
            </div>
            <div className="bg-slate-800/50 rounded-xl p-4 border border-slate-700">
              <p className="text-[10px] text-slate-500 uppercase tracking-wide mb-1">DB Health</p>
              <DbHealthIndicator plaidActive={org.dbHealth.plaidActive} stripeActive={org.dbHealth.stripeActive} />
            </div>
            <div className="bg-slate-800/50 rounded-xl p-4 border border-slate-700">
              <p className="text-[10px] text-slate-500 uppercase tracking-wide mb-1">Users</p>
              <p className="text-sm text-slate-200 font-semibold">{org.userCount}</p>
            </div>
          </div>

          {/* Org info */}
          <div className="space-y-2 text-sm">
            {org.email && <div className="flex justify-between"><span className="text-slate-500">Email</span><span className="text-slate-300">{org.email}</span></div>}
            {org.ein && <div className="flex justify-between"><span className="text-slate-500">EIN</span><span className="text-slate-300 font-mono">{org.ein}</span></div>}
            {org.lastReconciledAt && (
              <div className="flex justify-between">
                <span className="text-slate-500">Last Reconciled</span>
                <span className={cn("text-slate-300", org.unreconciledAlert && "text-amber-400")}>
                  {format(new Date(org.lastReconciledAt), "MMM d, yyyy")}
                  {org.unreconciledAlert && " ⚠"}
                </span>
              </div>
            )}
            <div className="flex justify-between">
              <span className="text-slate-500">Joined</span>
              <span className="text-slate-300">{format(new Date(org.createdAt), "MMM d, yyyy")}</span>
            </div>
          </div>

          {/* Global reset success/error banner */}
          {resetMsg && (
            <div className={cn(
              "flex items-start gap-2 p-3 rounded-lg border text-sm",
              resetMsg.ok
                ? "bg-emerald-950/50 border-emerald-800 text-emerald-400"
                : "bg-red-950/50 border-red-800 text-red-400"
            )}>
              {resetMsg.ok ? <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" /> : <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />}
              {resetMsg.text}
            </div>
          )}

          {/* Enterprise features */}
          <div className="rounded-xl border border-sky-800/40 bg-sky-950/20 p-4 space-y-3">
            <h4 className="text-[11px] text-sky-400 uppercase tracking-wide font-semibold flex items-center gap-1.5">
              <Building2 className="h-3.5 w-3.5" /> Enterprise Features
            </h4>
            <div className="flex items-start justify-between gap-3">
              <p className="text-xs text-slate-400 leading-relaxed">
                {enterprise
                  ? "Turned on by you. This organization has Enterprise features regardless of its Stripe plan."
                  : "Not turned on manually. This organization gets Enterprise features only if it has an active Enterprise subscription in Stripe."}
                {" "}This does not change billing or comp status.
              </p>
              <button
                onClick={handleToggleEnterprise}
                disabled={enterpriseSaving}
                className={cn(
                  "shrink-0 flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold disabled:opacity-50 transition-colors",
                  enterprise
                    ? "bg-slate-800 border border-sky-800 text-sky-400 hover:bg-slate-700"
                    : "bg-sky-700 hover:bg-sky-600 text-white"
                )}
              >
                {enterpriseSaving && <RefreshCw className="h-3 w-3 animate-spin" />}
                {enterprise ? "Turn off" : "Turn on"}
              </button>
            </div>
            {enterpriseError && <p className="text-xs text-red-400">{enterpriseError}</p>}
          </div>

          {/* Comped / Free Account */}
          <div className="rounded-xl border border-purple-800/40 bg-purple-950/20 p-4 space-y-3">
            <h4 className="text-[11px] text-purple-400 uppercase tracking-wide font-semibold flex items-center gap-1.5">
              <Gift className="h-3.5 w-3.5" /> Comped / Free Account
            </h4>
            {isComped ? (
              <div className="space-y-2">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="text-sm text-purple-300 font-medium">This account has complimentary access</p>
                    {compedNote && <p className="text-xs text-purple-400/80 mt-0.5">{compedNote}</p>}
                  </div>
                  <button
                    onClick={handleRemoveComp}
                    disabled={compedSaving}
                    className="shrink-0 flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-800 border border-purple-800 text-purple-400 text-xs font-semibold hover:bg-slate-700 disabled:opacity-50 transition-colors"
                  >
                    {compedSaving ? <RefreshCw className="h-3 w-3 animate-spin" /> : null}
                    Remove Comp
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                <p className="text-xs text-slate-500">Grant this organization free access without a subscription.</p>
                <div className="flex gap-2">
                  <input
                    type="text"
                    placeholder="Note (e.g. beta partner, grant-funded)…"
                    value={compedNoteInput}
                    onChange={e => setCompedNoteInput(e.target.value)}
                    className="flex-1 h-8 px-3 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 text-xs focus:outline-none focus:ring-2 focus:ring-purple-700 placeholder:text-slate-500"
                  />
                  <button
                    onClick={handleMarkComped}
                    disabled={compedSaving}
                    className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-purple-700 hover:bg-purple-600 disabled:opacity-50 text-white text-xs font-semibold transition-colors shrink-0"
                  >
                    {compedSaving ? <RefreshCw className="h-3 w-3 animate-spin" /> : <Gift className="h-3 w-3" />}
                    Mark Comped
                  </button>
                </div>
              </div>
            )}
            {compedMsg && (
              <div className={cn(
                "flex items-center gap-2 text-xs rounded-lg px-3 py-2",
                compedMsg.ok ? "text-purple-400 bg-purple-950/50" : "text-red-400 bg-red-950/40"
              )}>
                {compedMsg.ok ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0" /> : <AlertTriangle className="h-3.5 w-3.5 shrink-0" />}
                {compedMsg.text}
              </div>
            )}
          </div>

          {/* Team Members + Password Reset */}
          <div>
            <h4 className="text-[11px] text-slate-500 uppercase tracking-wide mb-3">Team Members & Password Reset</h4>
            {!detail ? (
              <div className="text-sm text-slate-600 flex items-center gap-2">
                <RefreshCw className="h-3.5 w-3.5 animate-spin" /> Loading…
              </div>
            ) : (
              <div className="rounded-xl border border-slate-800 overflow-hidden divide-y divide-slate-800">
                {(detail.users ?? []).map((u: any) => (
                  <div key={u.id}>
                    {/* User row */}
                    <div className="flex items-center justify-between px-4 py-2.5">
                      <div className="min-w-0">
                        <div className="text-sm text-slate-200 font-medium truncate">{u.name || u.email}</div>
                        <div className="text-xs text-slate-500 truncate">{u.email}</div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0 ml-2">
                        <span className="text-[10px] font-mono text-slate-500 bg-slate-800 px-2 py-0.5 rounded">{u.role}</span>
                        <span className={cn("w-1.5 h-1.5 rounded-full shrink-0", u.isActive ? "bg-emerald-500" : "bg-slate-600")} />
                        <button
                          onClick={() => resetUserId === u.id ? setResetUserId(null) : openReset(u.id)}
                          className={cn(
                            "flex items-center gap-1 px-2 py-1 rounded text-[10px] font-semibold border transition-colors",
                            resetUserId === u.id
                              ? "bg-slate-700 border-slate-600 text-slate-300"
                              : "bg-amber-950/50 border-amber-800 text-amber-400 hover:bg-amber-900/50"
                          )}
                        >
                          <KeyRound className="h-3 w-3" />
                          {resetUserId === u.id ? "Cancel" : "Reset PW"}
                        </button>
                      </div>
                    </div>

                    {/* Inline password reset form */}
                    {resetUserId === u.id && (
                      <form
                        onSubmit={handleResetPassword}
                        className="px-4 pb-3 pt-1 bg-slate-800/40 border-t border-slate-700/50"
                      >
                        <p className="text-[11px] text-slate-500 mb-2">
                          Set a new password for <span className="text-slate-300 font-medium">{u.email}</span>
                        </p>
                        <div className="flex items-center gap-2">
                          <div className="relative flex-1">
                            <input
                              type={showNewPw ? "text" : "password"}
                              value={newPw}
                              onChange={e => setNewPw(e.target.value)}
                              placeholder="New password (min 8 chars)"
                              minLength={8}
                              required
                              className="w-full h-8 px-3 pr-8 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 text-xs focus:outline-none focus:ring-2 focus:ring-amber-700"
                            />
                            <button
                              type="button"
                              onClick={() => setShowNewPw(p => !p)}
                              className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300"
                            >
                              {showNewPw ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                            </button>
                          </div>
                          <button
                            type="submit"
                            disabled={resetting || newPw.length < 8}
                            className="h-8 px-3 rounded-lg bg-amber-700 hover:bg-amber-600 disabled:opacity-50 text-white text-xs font-semibold flex items-center gap-1 transition-colors shrink-0"
                          >
                            {resetting ? <RefreshCw className="h-3 w-3 animate-spin" /> : <KeyRound className="h-3 w-3" />}
                            {resetting ? "Saving…" : "Set Password"}
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Footer — always visible at the bottom */}
        <div className="shrink-0 px-6 py-4 border-t border-slate-800 flex items-center gap-3 bg-slate-900">
          <button
            onClick={handleImpersonate}
            disabled={!org.isActive || impersonating}
            className="flex items-center gap-2 px-4 py-2 bg-blue-700 hover:bg-blue-600 disabled:opacity-50 text-white text-sm font-semibold rounded-lg transition-colors"
          >
            {impersonating ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Eye className="h-4 w-4" />}
            {impersonating ? "Switching…" : "Log in as Tenant"}
          </button>
          <StatusSelector org={org} onUpdate={() => { onRefresh(); onClose(); }} />
        </div>
      </div>
    </div>
  );
}

// ── Main Page ──────────────────────────────────────────────────────────────────
export default function AdminCommandCenter() {
  const [, setLocation] = useLocation();
  const [authChecked, setAuthChecked]       = useState(false);
  const [stats, setStats]                   = useState<Stats | null>(null);
  const [orgs, setOrgs]                     = useState<OrgRow[]>([]);
  const [loading, setLoading]               = useState(true);
  const [search, setSearch]                 = useState("");
  const [statusFilter, setStatusFilter]     = useState<"ALL" | OrgStatus>("ALL");
  const [selectedOrg, setSelectedOrg]       = useState<OrgRow | null>(null);
  const [togglingMaint, setTogglingMaint]   = useState(false);
  const [impersonating, setImpersonating]   = useState<string | null>(null);
  const [messages, setMessages]             = useState<any[]>([]);
  const [msgLoading, setMsgLoading]         = useState(false);
  const [expandedMsg, setExpandedMsg]       = useState<string | null>(null);
  const [replyBody, setReplyBody]           = useState<Record<string, string>>({});
  const [sendingReply, setSendingReply]     = useState<string | null>(null);
  const [msgTab, setMsgTab]                 = useState<"inbox" | "all">("inbox");

  async function loadMessages() {
    setMsgLoading(true);
    try {
      const msgs = await apiFetch("/api/help-messages?scope=all");
      setMessages(msgs);
    } catch { }
    finally { setMsgLoading(false); }
  }

  async function sendReply(parentId: string) {
    const body = replyBody[parentId]?.trim();
    if (!body) return;
    setSendingReply(parentId);
    try {
      await apiFetch(`/api/help-messages/${parentId}/reply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body }),
      });
      setReplyBody(prev => ({ ...prev, [parentId]: "" }));
      await loadMessages();
    } finally { setSendingReply(null); }
  }

  // Auth guard
  useEffect(() => {
    const storedToken = localStorage.getItem("ml_token");
    fetch(apiUrl("/api/auth/me"), {
      credentials: "include",
      headers: storedToken ? { Authorization: `Bearer ${storedToken}` } : undefined,
    })
      .then(r => r.ok ? r.json() : null)
      .then(user => {
        if (!user?.isPlatformAdmin) { setLocation("/admin/login"); return; }
        setAuthChecked(true);
      })
      .catch(() => setLocation("/admin/login"));
  }, []);

  async function loadData() {
    setLoading(true);
    try {
      const [s, o] = await Promise.all([
        apiFetch("/api/master-admin/stats"),
        apiFetch("/api/master-admin/organizations"),
      ]);
      setStats(s);
      setOrgs(o);
      // Keep selectedOrg in sync so the open drawer reflects fresh data
      setSelectedOrg(prev => prev ? (o.find((x: OrgRow) => x.id === prev.id) ?? prev) : null);
    } catch (e: any) {
      console.error("Failed to load admin data:", e.message);
    } finally { setLoading(false); }
  }

  useEffect(() => { if (authChecked) { loadData(); loadMessages(); } }, [authChecked]);

  async function toggleGlobalMaintenance() {
    if (!stats) return;
    const newVal = !stats.globalMaintenanceMode;
    if (!newVal || confirm(`Enable Global Maintenance Mode? This will show a 'Back Soon' notice to ALL tenant users.`)) {
      setTogglingMaint(true);
      try {
        await apiFetch("/api/master-admin/system/maintenance", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: newVal }),
        });
        await loadData();
      } finally { setTogglingMaint(false); }
    }
  }

  async function handleImpersonate(org: OrgRow) {
    setImpersonating(org.id);
    try {
      const data = await apiFetch(`/api/master-admin/impersonate/${org.id}`, { method: "POST" });
      if (data?.token) localStorage.setItem("ml_token", data.token);
      window.location.href = `${BASE}/dashboard`;
    } catch (e: any) {
      alert(e.message || "Impersonation failed");
      setImpersonating(null);
    }
  }

  const filtered = useMemo(() => {
    return orgs.filter(o => {
      const matchSearch = !search ||
        o.name.toLowerCase().includes(search.toLowerCase()) ||
        o.companyCode.toLowerCase().includes(search.toLowerCase()) ||
        (o.ein ?? "").toLowerCase().includes(search.toLowerCase());
      const matchStatus = statusFilter === "ALL" || o.status === statusFilter;
      return matchSearch && matchStatus;
    });
  }, [orgs, search, statusFilter]);

  if (!authChecked) {
    return (
      <div className="min-h-screen bg-slate-950 flex items-center justify-center">
        <div className="w-6 h-6 border-2 border-red-500 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  const kpiCards = [
    { label: "Total Tenants", value: stats?.totalOrgs ?? "—", icon: Building2, color: "text-white", bg: "bg-slate-800", border: "border-slate-700" },
    { label: "Active Orgs", value: stats?.activeOrgs ?? "—", icon: CheckCircle2, color: "text-emerald-400", bg: "bg-emerald-950/40", border: "border-emerald-800/50" },
    { label: "Paid Subscriptions", value: stats?.paidSubscriptions ?? "—", icon: TrendingUp, color: "text-blue-400", bg: "bg-blue-950/40", border: "border-blue-800/50" },
    { label: "Global Alerts", value: stats?.globalAlerts ?? "—", icon: AlertTriangle, color: "text-amber-400", bg: "bg-amber-950/40", border: "border-amber-800/50",
      subtitle: stats?.globalAlerts ? "Unreconciled 30+ days" : undefined },
    { label: "Suspended", value: stats?.suspendedOrgs ?? "—", icon: Ban, color: "text-red-400", bg: "bg-red-950/40", border: "border-red-800/50" },
    { label: "Total Users", value: stats?.totalUsers ?? "—", icon: Users, color: "text-violet-400", bg: "bg-violet-950/40", border: "border-violet-800/50" },
  ];

  return (
    <AdminLayout title="Command Center">
      <div className="space-y-6 max-w-7xl">

        {/* KPI Cards */}
        <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3">
          {kpiCards.map(({ label, value, icon: Icon, color, bg, border, subtitle }) => (
            <div key={label} className={cn("rounded-xl border p-4", bg, border)}>
              <div className="flex items-center gap-2 mb-2">
                <Icon className={cn("h-4 w-4 shrink-0", color)} />
                <p className="text-[10px] text-slate-500 uppercase tracking-wide leading-tight">{label}</p>
              </div>
              <p className={cn("text-2xl font-bold tabular-nums", color)}>
                {loading ? "…" : value}
              </p>
              {subtitle && <p className="text-[10px] text-amber-500 mt-1">{subtitle}</p>}
            </div>
          ))}
        </div>

        {/* Global Controls */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {/* Maintenance Mode */}
          <div className={cn(
            "rounded-xl border p-5 flex items-start justify-between gap-4 transition-colors",
            stats?.globalMaintenanceMode ? "bg-amber-950/40 border-amber-700" : "bg-slate-900 border-slate-800"
          )}>
            <div>
              <div className="flex items-center gap-2 mb-1">
                <Globe className={cn("h-4 w-4", stats?.globalMaintenanceMode ? "text-amber-400" : "text-slate-500")} />
                <p className="text-sm font-bold text-slate-200">Global Maintenance Mode</p>
              </div>
              <p className="text-[11px] text-slate-500 leading-relaxed">
                {stats?.globalMaintenanceMode
                  ? "ALL tenant apps are showing a 'Back Soon' screen. Toggle off to restore access."
                  : "Toggle ON to put all tenant apps in maintenance mode simultaneously."}
              </p>
            </div>
            <button
              onClick={toggleGlobalMaintenance}
              disabled={togglingMaint || loading}
              className="shrink-0 mt-0.5 disabled:opacity-50 transition-colors"
              title={stats?.globalMaintenanceMode ? "Disable maintenance mode" : "Enable maintenance mode"}
            >
              {togglingMaint ? (
                <RefreshCw className="h-8 w-8 animate-spin text-slate-500" />
              ) : stats?.globalMaintenanceMode ? (
                <ToggleRight className="h-8 w-8 text-amber-400" />
              ) : (
                <ToggleLeft className="h-8 w-8 text-slate-600" />
              )}
            </button>
          </div>

          {/* Quick stats */}
          <div className="lg:col-span-2 rounded-xl border border-slate-800 bg-slate-900 p-5">
            <p className="text-[10px] text-slate-500 uppercase tracking-wide mb-3">Platform Breakdown</p>
            <div className="grid grid-cols-3 gap-4">
              {[
                { label: "Trial Orgs", value: stats?.trialOrgs ?? "—", color: "text-blue-400" },
                { label: "Paid Orgs", value: stats?.paidSubscriptions ?? "—", color: "text-emerald-400" },
                { label: "Alerts", value: stats?.globalAlerts ?? "—", color: stats?.globalAlerts ? "text-amber-400" : "text-slate-500" },
              ].map(({ label, value, color }) => (
                <div key={label} className="text-center">
                  <p className={cn("text-xl font-bold tabular-nums", color)}>{loading ? "…" : value}</p>
                  <p className="text-[10px] text-slate-500 mt-0.5">{label}</p>
                </div>
              ))}
            </div>
          </div>
        </div>

        <MfaCard />

        {/* ── User Messages Inbox ──────────────────────────────────────────── */}
        {(() => {
          const userMsgs = messages.filter(m => m.direction === "USER_TO_ADMIN");
          const unread = userMsgs.filter(m => !m.isRead).length;
          return (
            <div className="rounded-xl border border-slate-800 bg-slate-900 overflow-hidden">
              <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800">
                <div className="flex items-center gap-2">
                  <MessageSquare className="h-4 w-4 text-violet-400" />
                  <h2 className="text-sm font-bold text-slate-200">User Messages</h2>
                  {unread > 0 && (
                    <span className="px-2 py-0.5 rounded-full bg-violet-600 text-white text-[10px] font-bold">{unread} new</span>
                  )}
                </div>
                <button onClick={loadMessages} disabled={msgLoading} className="h-7 w-7 flex items-center justify-center rounded-lg bg-slate-800 border border-slate-700 text-slate-400 hover:text-slate-200 disabled:opacity-50">
                  <RefreshCw className={cn("h-3.5 w-3.5", msgLoading && "animate-spin")} />
                </button>
              </div>
              {msgLoading ? (
                <div className="py-8 text-center text-slate-600 text-sm">Loading messages…</div>
              ) : userMsgs.length === 0 ? (
                <div className="py-8 text-center text-slate-600 text-sm">No user messages yet. They appear here when users click "Message Admin" in the Help sidebar.</div>
              ) : (
                <div className="divide-y divide-slate-800/60">
                  {userMsgs.map((msg) => {
                    const thread = messages.filter(m => m.parentId === msg.id || m.id === msg.id);
                    const isExpanded = expandedMsg === msg.id;
                    return (
                      <div key={msg.id}>
                        <button
                          onClick={() => setExpandedMsg(isExpanded ? null : msg.id)}
                          className="w-full flex items-start gap-3 px-5 py-4 text-left hover:bg-slate-800/40 transition-colors"
                        >
                          <div className={cn("w-2 h-2 rounded-full mt-1.5 shrink-0", msg.isRead ? "bg-slate-700" : "bg-violet-500")} />
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-sm font-semibold text-slate-200 truncate">{msg.subject}</span>
                              <span className="text-[10px] text-slate-500">{msg.userName || msg.userEmail} · {msg.companyId}</span>
                            </div>
                            <p className="text-xs text-slate-400 mt-0.5 line-clamp-2">{msg.body}</p>
                            <p className="text-[10px] text-slate-600 mt-1">{new Date(msg.createdAt).toLocaleString()}</p>
                          </div>
                          {isExpanded ? <ChevronDown className="h-4 w-4 text-slate-500 shrink-0" /> : <ChevronRight className="h-4 w-4 text-slate-500 shrink-0" />}
                        </button>
                        {isExpanded && (
                          <div className="px-5 pb-5 space-y-3 bg-slate-950/30">
                            <div className="p-3 rounded-lg bg-slate-800/60 border border-slate-700 text-sm text-slate-300 leading-relaxed">
                              {msg.body}
                            </div>
                            {messages.filter(m => m.parentId === msg.id).map((reply) => (
                              <div key={reply.id} className="ml-4 p-3 rounded-lg bg-violet-950/30 border border-violet-900/50 text-sm">
                                <p className="text-[10px] font-bold text-violet-400 mb-1">Admin Reply · {new Date(reply.createdAt).toLocaleString()}</p>
                                <p className="text-slate-300 leading-relaxed">{reply.body}</p>
                              </div>
                            ))}
                            <div className="flex gap-2">
                              <textarea
                                value={replyBody[msg.id] ?? ""}
                                onChange={e => setReplyBody(prev => ({ ...prev, [msg.id]: e.target.value }))}
                                placeholder="Type your reply…"
                                rows={2}
                                className="flex-1 px-3 py-2 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 text-sm placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-violet-700 resize-none"
                              />
                              <button
                                onClick={() => sendReply(msg.id)}
                                disabled={!replyBody[msg.id]?.trim() || sendingReply === msg.id}
                                className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-violet-700 hover:bg-violet-600 disabled:opacity-40 text-white text-sm font-semibold transition-colors self-end"
                              >
                                <Send className="h-3.5 w-3.5" />
                                {sendingReply === msg.id ? "…" : "Reply"}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })()}

        {/* Tenant Table */}
        <div className="rounded-xl border border-slate-800 bg-slate-900 overflow-hidden">
          {/* Table header */}
          <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800 gap-3 flex-wrap">
            <h2 className="text-sm font-bold text-slate-200">All Organizations</h2>
            <div className="flex items-center gap-3 flex-wrap">
              {/* Status filter */}
              <div className="flex items-center gap-1 text-xs">
                {(["ALL", "ACTIVE", "MAINTENANCE", "SUSPENDED"] as const).map(s => (
                  <button
                    key={s}
                    onClick={() => setStatusFilter(s)}
                    className={cn(
                      "px-2.5 py-1 rounded-lg font-medium transition-colors",
                      statusFilter === s ? "bg-slate-700 text-white" : "text-slate-500 hover:text-slate-300"
                    )}
                  >
                    {s === "ALL" ? "All" : s.charAt(0) + s.slice(1).toLowerCase()}
                  </button>
                ))}
              </div>
              {/* Search */}
              <div className="relative">
                <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-500 pointer-events-none" />
                <input
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  placeholder="Search name, code, EIN…"
                  className="h-8 pl-8 pr-3 text-sm rounded-lg bg-slate-800 border border-slate-700 text-slate-200 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-slate-600 w-52"
                />
              </div>
              {/* Refresh */}
              <button onClick={loadData} disabled={loading} className="h-8 w-8 flex items-center justify-center rounded-lg bg-slate-800 border border-slate-700 text-slate-400 hover:text-slate-200 disabled:opacity-50 transition-colors">
                <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
              </button>
            </div>
          </div>

          {/* Table */}
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-800 text-[10px] text-slate-500 uppercase tracking-wide">
                  <th className="text-left px-5 py-3 font-semibold">Organization</th>
                  <th className="text-left px-3 py-3 font-semibold">Code</th>
                  <th className="text-left px-3 py-3 font-semibold">Status</th>
                  <th className="text-center px-3 py-3 font-semibold">DB Health</th>
                  <th className="text-right px-3 py-3 font-semibold">Users</th>
                  <th className="text-left px-3 py-3 font-semibold">Joined</th>
                  <th className="text-right px-5 py-3 font-semibold">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {loading ? (
                  <tr><td colSpan={7} className="text-center py-12 text-slate-600">Loading…</td></tr>
                ) : filtered.length === 0 ? (
                  <tr><td colSpan={7} className="text-center py-12 text-slate-600">No organizations found</td></tr>
                ) : filtered.map(org => (
                  <tr
                    key={org.id}
                    className={cn(
                      "hover:bg-slate-800/50 transition-colors cursor-pointer",
                      org.status === "SUSPENDED" && "opacity-60"
                    )}
                    onClick={() => setSelectedOrg(org)}
                  >
                    <td className="px-5 py-3">
                      <div className="flex items-center gap-2">
                        {org.unreconciledAlert && (
                          <span title="Unreconciled 30+ days"><AlertTriangle className="h-3.5 w-3.5 text-amber-500 shrink-0" /></span>
                        )}
                        {org.status === "MAINTENANCE" && (
                          <span title="Maintenance mode"><Wrench className="h-3.5 w-3.5 text-amber-500 shrink-0" /></span>
                        )}
                        {org.status === "SUSPENDED" && (
                          <span title="Suspended"><Lock className="h-3.5 w-3.5 text-red-500 shrink-0" /></span>
                        )}
                        <span className="font-medium text-slate-200">{org.name}</span>
                        {org.isComped && (
                          <span className="inline-flex items-center gap-1 text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-purple-900/60 text-purple-400 border border-purple-800">
                            <Gift className="h-2.5 w-2.5" /> Comped
                          </span>
                        )}
                      </div>
                      {org.email && <div className="text-[11px] text-slate-500 mt-0.5">{org.email}</div>}
                    </td>
                    <td className="px-3 py-3">
                      <code className="text-xs font-mono bg-slate-800 px-2 py-0.5 rounded text-slate-400">{org.companyCode}</code>
                    </td>
                    <td className="px-3 py-3">
                      <StatusBadge status={org.status} subscriptionStatus={org.subscriptionStatus} isComped={org.isComped} />
                    </td>
                    <td className="px-3 py-3 text-center">
                      <div className="flex items-center justify-center">
                        <DbHealthIndicator plaidActive={org.dbHealth.plaidActive} stripeActive={org.dbHealth.stripeActive} />
                      </div>
                    </td>
                    <td className="px-3 py-3 text-right text-slate-400 tabular-nums">{org.userCount}</td>
                    <td className="px-3 py-3 text-slate-500 text-xs tabular-nums">{format(new Date(org.createdAt), "MMM d, yyyy")}</td>
                    <td className="px-5 py-3" onClick={e => e.stopPropagation()}>
                      <div className="flex items-center justify-end gap-2">
                        <button
                          onClick={e => { e.stopPropagation(); handleImpersonate(org); }}
                          disabled={!org.isActive || !!impersonating}
                          title="Log in as this tenant"
                          className="flex items-center gap-1 px-2.5 py-1 bg-blue-900/50 hover:bg-blue-800/70 border border-blue-800 text-blue-400 text-xs font-semibold rounded-lg disabled:opacity-40 transition-colors"
                        >
                          {impersonating === org.id ? <RefreshCw className="h-3 w-3 animate-spin" /> : <Eye className="h-3 w-3" />}
                          View As
                        </button>
                        <StatusSelector org={org} onUpdate={loadData} />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Table footer */}
          {!loading && (
            <div className="px-5 py-3 border-t border-slate-800 text-[11px] text-slate-600">
              Showing {filtered.length} of {orgs.length} organizations
            </div>
          )}
        </div>
      </div>

      {/* Org Detail Drawer */}
      {selectedOrg && (
        <OrgDetailDrawer
          org={selectedOrg}
          onClose={() => setSelectedOrg(null)}
          onRefresh={loadData}
        />
      )}
    </AdminLayout>
  );
}
