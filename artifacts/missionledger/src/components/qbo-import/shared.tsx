import { AlertTriangle } from "lucide-react";
import { authJsonFetch, readJsonSafe } from "@/lib/auth-fetch";

export class RequestError extends Error {}

export async function call<T>(path: string, method: string, body?: unknown): Promise<T> {
  const res = await authJsonFetch(`/api/qbo-import${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data = await readJsonSafe<any>(res);
  if (!res.ok) {
    const message = data?.message || data?.error;
    throw new RequestError(
      res.status === 413 ? "That file is too large." : typeof message === "string" && message !== "Internal server error" ? message : "Something went wrong. Try again.",
    );
  }
  return data as T;
}

export function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new RequestError("We couldn't read that file."));
    reader.onload = () => {
      const url = String(reader.result ?? "");
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.readAsDataURL(file);
  });
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
export const selectClass =
  "h-9 rounded-md border border-input bg-background px-2 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50";

export function StepCard({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border bg-card p-5 shadow-sm">
      <div className="mb-3 flex items-center gap-3">
        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-primary/10 text-sm font-semibold text-primary">{n}</span>
        <h2 className="text-lg font-semibold">{title}</h2>
      </div>
      {children}
    </section>
  );
}

export function Warnings({ items }: { items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
      <div className="mb-1 flex items-center gap-2 font-medium"><AlertTriangle className="h-4 w-4" /> Worth a look</div>
      <ul className="list-disc space-y-0.5 pl-5">{items.map((w, i) => <li key={i}>{w}</li>)}</ul>
    </div>
  );
}
