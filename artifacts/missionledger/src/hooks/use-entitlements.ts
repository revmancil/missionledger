import { useQuery } from "@tanstack/react-query";
import { authJsonFetch, readJsonSafe } from "@/lib/auth-fetch";

interface Entitlements {
  plan: "STARTER" | "PROFESSIONAL" | "ENTERPRISE" | "CUSTOM" | null;
  enterprise: boolean;
  financeAccess: boolean;
  memberAccess: boolean;
  pastoralAccess: boolean;
  /** Enterprise, without finance access: amounts are shown but not who gave. */
  hidesGivers: boolean;
}

const NONE: Entitlements = {
  plan: null, enterprise: false, financeAccess: false, memberAccess: false, pastoralAccess: false, hidesGivers: false,
};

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
