/** "Book a demo" and "Contact sales": saves the request and emails it to the sales inbox. */
import * as React from "react";
import { useSearch } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getAttribution } from "@/lib/attribution";
import { Container } from "../ui";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
const field = "w-full rounded-md border border-input bg-background px-3 py-2 text-sm";

export default function Demo() {
  const interest = new URLSearchParams(useSearch()).get("interest") ?? "";
  const [form, setForm] = React.useState({ name: "", email: "", organization: "", organizationType: "CHURCH", message: "", website: "" });
  const [state, setState] = React.useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = React.useState("");
  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setState("sending");
    setError("");
    try {
      const res = await fetch(`${BASE}/api/marketing/demo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...form, interest, touch: getAttribution()?.last ?? null }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "Please try again.");
      setState("sent");
    } catch (err: any) {
      setError(err.message || "Please try again.");
      setState("idle");
    }
  };

  const custom = interest === "custom";
  return (
    <section className="py-16">
      <Container className="max-w-xl">
        <h1 className="text-3xl font-extrabold tracking-tight text-foreground">
          {custom ? "Contact sales" : "Book a demo"}
        </h1>
        <p className="mt-3 text-muted-foreground">
          {custom
            ? "Tell us how your organization works and we'll talk through a custom plan."
            : "Tell us a little about your organization and we'll be in touch to arrange a walkthrough."}
        </p>
        {state === "sent" ? (
          <p className="mt-8 rounded-lg border border-border bg-card p-6 text-foreground" role="status">
            Thank you. We have your request and will reply by email.
          </p>
        ) : (
          <form onSubmit={submit} className="mt-8 space-y-4">
            <label className="block space-y-1 text-sm font-medium">Your name
              <Input required autoComplete="name" value={form.name} onChange={set("name")} />
            </label>
            <label className="block space-y-1 text-sm font-medium">Email
              <Input required type="email" autoComplete="email" value={form.email} onChange={set("email")} />
            </label>
            <label className="block space-y-1 text-sm font-medium">Organization
              <Input required autoComplete="organization" value={form.organization} onChange={set("organization")} />
            </label>
            <label className="block space-y-1 text-sm font-medium">Type of organization
              <select className={field} value={form.organizationType} onChange={set("organizationType")}>
                <option value="CHURCH">Church</option>
                <option value="NONPROFIT">Nonprofit</option>
                <option value="MEMBERSHIP">Association or membership organization</option>
              </select>
            </label>
            <label className="block space-y-1 text-sm font-medium">What would you like to see? (optional)
              <textarea className={field} rows={4} maxLength={2000} value={form.message} onChange={set("message")} />
            </label>
            {/* Left empty by people; form-filling bots tend to complete it. */}
            <input type="text" name="website" tabIndex={-1} autoComplete="off" aria-hidden="true" className="hidden" value={form.website} onChange={set("website")} />
            <p className="text-xs text-muted-foreground">Please don't include financial or donor information.</p>
            {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
            <Button type="submit" className="h-11 w-full" disabled={state === "sending"}>
              {state === "sending" ? "Sending…" : "Send request"}
            </Button>
          </form>
        )}
      </Container>
    </section>
  );
}
