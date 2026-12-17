import { useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getGetMeQueryKey } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AlertCircle, Eye, EyeOff } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/hooks/use-auth";
import { authJsonFetch, readJsonSafe } from "@/lib/auth-fetch";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

/** Shown in place of the app while the signed-in person is still on a password an admin gave them. */
export default function SetPasswordPage() {
  const qc = useQueryClient();
  const { logout } = useAuth();
  const [temporary, setTemporary] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const mismatch = confirm.length > 0 && password !== confirm;
  const canSubmit = !!temporary && password.length >= 8 && password === confirm;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setLoading(true);
    setError("");
    try {
      const res = await authJsonFetch("/api/auth/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword: temporary, newPassword: password }),
      });
      const data = await readJsonSafe<any>(res);
      if (!res.ok) {
        setError(
          data?.error === "Current password is incorrect."
            ? "That temporary password isn't right. Check it and try again."
            : data?.message || data?.error || "Something went wrong. Please try again.",
        );
        return;
      }
      if (data?.token) localStorage.setItem("ml_token", data.token);
      toast.success("Your password is set.");
      qc.setQueryData(getGetMeQueryKey(), (me: any) => (me ? { ...me, mustChangePassword: false } : me));
      void qc.invalidateQueries();
    } catch {
      setError("Unable to connect. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-slate-50 to-slate-100 px-4 py-8">
      <div className="w-full max-w-md">
        <div className="bg-white rounded-2xl shadow-lg border border-slate-200 p-8">
          <div className="flex justify-center mb-6">
            <img src={`${BASE}/images/logo.png`} alt="MissionLedger" className="h-16 object-contain" />
          </div>

          <div className="text-center mb-6">
            <h2 className="text-xl font-semibold text-slate-800 mb-1">Choose your password</h2>
            <p className="text-sm text-slate-500">
              You signed in with a temporary password. Pick one that only you know to continue.
            </p>
          </div>

          {error && (
            <div role="alert" className="flex items-center gap-2 p-3 rounded-md bg-red-50 border border-red-200 text-sm text-red-700 mb-4">
              <AlertCircle className="h-4 w-4 shrink-0" />
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <Label htmlFor="temporary" className="text-sm">Temporary password</Label>
              <Input
                id="temporary"
                type={showPw ? "text" : "password"}
                autoComplete="current-password"
                placeholder="The one you just signed in with"
                className="mt-1"
                value={temporary}
                onChange={(e) => setTemporary(e.target.value)}
                required
              />
            </div>

            <div>
              <Label htmlFor="password" className="text-sm">New password</Label>
              <div className="relative mt-1">
                <Input
                  id="password"
                  type={showPw ? "text" : "password"}
                  autoComplete="new-password"
                  placeholder="At least 8 characters"
                  className="pr-10"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPw((v) => !v)}
                  aria-label={showPw ? "Hide passwords" : "Show passwords"}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                >
                  {showPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            <div>
              <Label htmlFor="confirm" className="text-sm">Confirm new password</Label>
              <Input
                id="confirm"
                type={showPw ? "text" : "password"}
                autoComplete="new-password"
                placeholder="Re-enter password"
                className={`mt-1 ${mismatch ? "border-red-400 focus-visible:ring-red-300" : ""}`}
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                required
              />
              {mismatch && <p className="text-xs text-red-600 mt-1">Passwords do not match.</p>}
            </div>

            <Button
              type="submit"
              className="w-full bg-[hsl(210,60%,25%)] hover:bg-[hsl(210,60%,20%)] text-white"
              disabled={loading || !canSubmit}
            >
              {loading ? "Saving…" : "Save and continue"}
            </Button>
          </form>

          <div className="mt-5 text-center">
            <button type="button" onClick={() => void logout()} className="text-sm text-[hsl(210,60%,35%)] hover:underline">
              Sign out
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
