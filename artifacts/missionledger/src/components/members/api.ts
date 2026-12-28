import { authJsonFetch, readJsonSafe } from "@/lib/auth-fetch";

/** A JSON request that throws the server's own message when it refuses. */
export async function memberApi<T>(url: string, method = "GET", body?: unknown): Promise<T> {
  const res = await authJsonFetch(url, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data = await readJsonSafe<any>(res);
  if (!res.ok) throw new Error(data?.message ?? data?.error ?? "Something went wrong. Try again.");
  return data as T;
}

export type Status = "MEMBER" | "VISITOR" | "FORMER" | "GIVER";
export const STATUS_LABELS: Record<Status, string> = {
  MEMBER: "Member", VISITOR: "Visitor", FORMER: "Former", GIVER: "Giver only",
};
export const ROLE_LABELS: Record<string, string> = { HEAD: "Head", SPOUSE: "Spouse", CHILD: "Child", OTHER: "Other" };

export interface Person {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  notes: string | null;
  isActive: boolean;
  status: Status;
  householdId: string | null;
  householdRole: string | null;
  householdName?: string | null;
  birthDate: string | null;
  joinDate: string | null;
  baptismDate: string | null;
}

export interface Household { id: string; name: string; members: string[] }
export interface Group { id: string; name: string; count: number }

export const filterClass = "h-9 rounded-md border border-input bg-background px-2 text-sm";
export const selectClass = `${filterClass} w-full`;
export const usDate = (ymd: string | null) => (ymd ? `${ymd.slice(5, 7)}/${ymd.slice(8, 10)}/${ymd.slice(0, 4)}` : "—");
