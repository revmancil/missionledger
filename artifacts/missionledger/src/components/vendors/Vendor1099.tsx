import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { authJsonFetch, readJsonSafe } from "@/lib/auth-fetch";
import { cn } from "@/lib/utils";

export type Treatment = "AUTO" | "NEC" | "MISC_RENT" | "NOT_REQUIRED";

/**
 * Each vendor's 1099 choice, the same one the 1099s page sets. Only fetched for Enterprise
 * organizations and people with finance access; the API enforces that too.
 */
export function use1099Settings(enabled: boolean) {
  return useQuery<Map<string, Treatment>>({
    // Under "1099s" so a change made on either page refreshes both.
    queryKey: ["1099s", "settings"],
    enabled,
    retry: false,
    queryFn: async () => {
      const res = await authJsonFetch("/api/1099s/settings");
      const data = await readJsonSafe<{ vendorId: string; treatment: Treatment }[]>(res);
      if (!res.ok || !Array.isArray(data)) throw new Error("Could not load the 1099 choices");
      return new Map(data.map((s) => [s.vendorId, s.treatment]));
    },
  });
}

export function Select1099({
  vendor,
  value,
  className,
}: {
  vendor: { id: string; name: string };
  value: Treatment;
  className?: string;
}) {
  const queryClient = useQueryClient();
  const [saving, setSaving] = useState<Treatment | null>(null);

  const save = async (treatment: Treatment) => {
    setSaving(treatment);
    try {
      const res = await authJsonFetch(`/api/1099s/vendors/${vendor.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ treatment }),
      });
      const data = await readJsonSafe<{ error?: string; message?: string }>(res);
      if (!res.ok) throw new Error(data?.message || data?.error || "Could not save the 1099 choice");
      await queryClient.invalidateQueries({ queryKey: ["1099s"] });
    } catch (err: any) {
      toast.error(err.message || "Could not save the 1099 choice");
    } finally {
      setSaving(null);
    }
  };

  return (
    <select
      className={cn(
        "h-8 rounded-md border border-input bg-background px-2 text-xs shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50",
        className,
      )}
      value={saving ?? value}
      disabled={saving !== null}
      aria-label={`1099 for ${vendor.name}`}
      onChange={(e) => void save(e.target.value as Treatment)}
    >
      <option value="AUTO">Automatic</option>
      <option value="NEC">Yes, 1099-NEC</option>
      <option value="MISC_RENT">Yes, 1099-MISC (rent)</option>
      <option value="NOT_REQUIRED">No 1099</option>
    </select>
  );
}
