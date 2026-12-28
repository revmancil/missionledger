/** Say once whose each name on a Zelle payment is, so the gift shows on that person's record. */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AppLayout } from "@/components/layout/AppLayout";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { memberApi, usDate } from "@/components/members/api";

interface Name {
  key: string;
  bankName: string;
  status: "open" | "matched" | "notGift";
  matchId: string | null;
  person: string | null;
  suggestion?: string | null;
  count: number;
  total: number;
  first: string | null;
  last: string | null;
}

interface Choice { person?: string; notGift?: boolean }

const TABS = [
  { id: "open", label: "To match" },
  { id: "matched", label: "Matched" },
  { id: "notGift", label: "Not gifts" },
] as const;

const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
const same = (a: string, b: string) => a.trim().replace(/\s+/g, " ").toLowerCase() === b.trim().replace(/\s+/g, " ").toLowerCase();
const titleCase = (name: string) =>
  name.toLowerCase().replace(/(^|[\s'-])\p{L}/gu, (c) => c.toUpperCase()).replace(/\b(Ii|Iii|Iv)\b/g, (c) => c.toUpperCase());

export default function ZelleGiversPage() {
  const queries = useQueryClient();
  const [tab, setTab] = useState<(typeof TABS)[number]["id"]>("open");
  const [choices, setChoices] = useState<Record<string, Choice>>({});

  const { data, error, isLoading } = useQuery({
    queryKey: ["zelle-givers"],
    queryFn: async () => {
      // Names matched earlier go onto any payments that have arrived since.
      await memberApi("/api/giver-matches/zelle/apply", "POST");
      return memberApi<{ names: Name[]; people: string[]; sharedNames: string[] }>("/api/giver-matches/zelle");
    },
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });

  // Giving pages read the same payments.
  const refresh = () => queries.invalidateQueries();

  const names = data?.names ?? [];
  const open = names.filter((n) => n.status === "open");
  const shown = names.filter((n) => n.status === tab);
  const choiceFor = (n: Name): Choice => choices[n.key] ?? { person: n.suggestion ?? "" };
  const isShared = (name: string) => !!data?.sharedNames.some((s) => same(s, name));
  const ready = open.filter((n) => {
    const { notGift, person } = choiceFor(n);
    return notGift || (!!person?.trim() && !isShared(person));
  });
  const set = (n: Name, change: Choice) => setChoices((all) => ({ ...all, [n.key]: { ...choiceFor(n), ...change } }));

  const save = useMutation({
    mutationFn: () =>
      memberApi<{ named: number; added: number }>("/api/giver-matches/zelle", "POST", {
        decisions: ready.map((n) => ({ bankName: n.bankName, personName: choiceFor(n).person, notGift: choiceFor(n).notGift })),
      }),
    onSuccess: (done) => {
      toast.success(`${done.named} payment(s) matched${done.added ? `, ${done.added} new ${done.added === 1 ? "person" : "people"} added` : ""}.`);
      setChoices({});
      refresh();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const remove = useMutation({
    mutationFn: (matchId: string) => memberApi(`/api/giver-matches/zelle/${matchId}`, "DELETE"),
    onSuccess: refresh,
    onError: (e: Error) => toast.error(e.message),
  });

  const fillBlanks = () =>
    setChoices((all) => ({
      ...all,
      ...Object.fromEntries(
        open.filter((n) => !choiceFor(n).notGift && !choiceFor(n).person?.trim()).map((n) => [n.key, { person: titleCase(n.bankName) }]),
      ),
    }));

  return (
    <AppLayout title="Zelle Givers">
      <div className="max-w-5xl space-y-4">
        <p className="text-sm text-muted-foreground">
          The bank prints the sender's name on each Zelle payment. Say whose each name is once; it is remembered for later
          statements, and the gifts show on that person's record and year-end statement.
        </p>
        {isLoading && <p className="text-muted-foreground">Loading…</p>}
        {error && <p className="text-muted-foreground">{(error as Error).message}</p>}
        {data && !names.length && (
          <p className="rounded-xl border border-border bg-card p-4 text-sm">
            No Zelle payments are waiting. They appear here after bank statements are imported.
          </p>
        )}
        {!!names.length && (
          <>
            <div className="flex flex-wrap gap-2">
              {TABS.map((t) => (
                <Button key={t.id} size="sm" variant={tab === t.id ? "default" : "outline"} onClick={() => setTab(t.id)}>
                  {t.label} ({names.filter((n) => n.status === t.id).length})
                </Button>
              ))}
            </div>
            {tab === "open" && !!open.length && (
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" disabled={!ready.length || save.isPending} onClick={() => save.mutate()}>
                  {save.isPending ? "Saving…" : `Save ${ready.length} of ${open.length}`}
                </Button>
                <Button size="sm" variant="outline" onClick={fillBlanks}>Use the statement name for the blanks</Button>
              </div>
            )}
            <datalist id="zelle-people">
              {data!.people.map((p) => <option key={p} value={p} />)}
            </datalist>
            <div className="overflow-x-auto rounded-xl border border-border bg-card">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs uppercase tracking-wider text-muted-foreground">
                    <th className="p-3">Name on the statement</th>
                    <th className="p-3 text-right">Payments</th>
                    <th className="p-3 text-right">Total</th>
                    <th className="p-3">{tab === "notGift" ? "" : "Person"}</th>
                    <th className="p-3" />
                  </tr>
                </thead>
                <tbody>
                  {shown.map((n) => (
                    <tr key={n.key} className="border-b border-border last:border-0 align-top">
                      <td className="p-3">
                        {n.bankName}
                        {n.first && (
                          <span className="block text-xs text-muted-foreground">
                            {n.first === n.last ? usDate(n.first) : `${usDate(n.first)} to ${usDate(n.last)}`}
                          </span>
                        )}
                      </td>
                      <td className="p-3 text-right tabular-nums">{n.count}</td>
                      <td className="p-3 text-right tabular-nums">{money(n.total)}</td>
                      {n.status === "open" ? (
                        <>
                          <td className="p-3">
                            <Input
                              list="zelle-people"
                              aria-label={`Person for ${n.bankName}`}
                              placeholder="Type a name"
                              className="min-w-48"
                              disabled={choiceFor(n).notGift}
                              value={choiceFor(n).notGift ? "" : choiceFor(n).person ?? ""}
                              onChange={(e) => set(n, { person: e.target.value })}
                            />
                            {!choiceFor(n).notGift && choiceFor(n).person?.trim() && (
                              <span className="text-xs text-muted-foreground">
                                {isShared(choiceFor(n).person!)
                                  ? "Two people have this name. Rename or merge one on the Members page."
                                  : data!.people.some((p) => same(p, choiceFor(n).person!)) ? "In your directory" : "Will be added as a new person"}
                              </span>
                            )}
                          </td>
                          <td className="p-3">
                            <label className="flex items-center gap-2 whitespace-nowrap">
                              <Checkbox checked={!!choiceFor(n).notGift} onCheckedChange={(v) => set(n, { notGift: v === true })} />
                              Not a gift
                            </label>
                          </td>
                        </>
                      ) : (
                        <>
                          <td className="p-3">{n.person ?? ""}</td>
                          <td className="p-3 text-right">
                            <Button size="sm" variant="ghost" disabled={remove.isPending} onClick={() => remove.mutate(n.matchId!)}>
                              Change
                            </Button>
                          </td>
                        </>
                      )}
                    </tr>
                  ))}
                  {!shown.length && (
                    <tr><td colSpan={5} className="p-4 text-muted-foreground">Nothing here.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </AppLayout>
  );
}
