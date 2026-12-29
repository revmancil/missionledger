/** What the payroll screens share. */
import { authJsonFetch, readJsonSafe } from "@/lib/auth-fetch";

export class ApiError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

export async function api<T>(url: string, method = "GET", body?: unknown): Promise<T> {
  const res = await authJsonFetch(url, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data = await readJsonSafe<any>(res);
  if (!res.ok) throw new ApiError(data?.message ?? data?.error ?? "Something went wrong. Try again.", data?.code);
  return data as T;
}

export const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
export const usDate = (d: string) => `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`;
export const SELECT = "flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm";
export const CARD = "rounded-xl border border-border bg-card p-4";
export const HEAD = "border-b border-border text-left text-xs uppercase tracking-wider text-muted-foreground";
