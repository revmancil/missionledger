import { useQuery } from "@tanstack/react-query";
import { authJsonFetch, readJsonSafe } from "@/lib/auth-fetch";

interface Entitlements {
  plan: "STARTER" | "PROFESSIONAL" | "ENTERPRISE" | "CUSTOM" | null;
  enterprise: boolean;
  financeAccess: boolean;
}

const NONE: Entitlements = { plan: null, enterprise: false, financeAccess: false };

/** What to show this person. Display only: the API enforces the same rules on every request. */
export function useEntitlements(): Entitlements {
  const { data } = useQuery<Entitlements>({
    queryKey: ["entitlements"],
    queryFn: async () => {
      const res = await authJsonFetch("/api/entitlements");
      if (!res.ok) throw new Error("Failed to load entitlements");
      return (await readJsonSafe<Entitlements>(res)) ?? NONE;
    },
    staleTime: 60_000,
    retry: false,
  });
  return data ?? NONE;
}
