/** The size and shape of the congregation in numbers, for the pastor and board. No names. */
import { useQuery } from "@tanstack/react-query";
import { AppLayout } from "@/components/layout/AppLayout";
import { memberApi } from "@/components/members/api";

interface Overview {
  activeMembers: number;
  inactiveMembers: number;
  families: number;
  membersWithoutFamily: number;
  adults: number;
  children: number;
  ageNotRecorded: number;
  visitors: number;
  formerMembers: number;
}

function Tile({ label, value, note }: { label: string; value: number; note?: string }) {
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <p className="text-xs uppercase tracking-wider text-muted-foreground">{label}</p>
      <p className="text-3xl font-semibold tabular-nums">{value.toLocaleString("en-US")}</p>
      {note && <p className="mt-1 text-xs text-muted-foreground">{note}</p>}
    </div>
  );
}

export default function MembershipPage() {
  const { data, error, isLoading } = useQuery({
    queryKey: ["membership-overview"],
    queryFn: () => memberApi<Overview>("/api/members/overview"),
    retry: false,
    // Member records change on another page, so read the counts again on every visit.
    staleTime: 0,
  });

  return (
    <AppLayout title="Membership Overview">
      {isLoading && <p className="text-muted-foreground">Loading…</p>}
      {error && <p className="text-muted-foreground">{(error as Error).message}</p>}
      {data && (
        <div className="max-w-4xl space-y-6">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Tile label="Active members" value={data.activeMembers} />
            <Tile label="Inactive members" value={data.inactiveMembers} />
            <Tile
              label="Families"
              value={data.families}
              note={data.membersWithoutFamily ? `${data.membersWithoutFamily} active ${data.membersWithoutFamily === 1 ? "member is" : "members are"} not in one` : undefined}
            />
            <Tile label="Visitors" value={data.visitors} />
          </div>
          <section>
            <h2 className="mb-2 font-semibold">Active members by age</h2>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <Tile label="Adults" value={data.adults} />
              <Tile label="Children" value={data.children} note="Under 18" />
              <Tile label="Age not recorded" value={data.ageNotRecorded} />
            </div>
          </section>
          <p className="text-sm text-muted-foreground">
            Age comes from the birthday, or from the family role when there is no birthday. Families are households with at
            least one active member.{data.formerMembers ? ` ${data.formerMembers} former ${data.formerMembers === 1 ? "member is" : "members are"} not counted above.` : ""} People
            recorded only as givers are not counted.
          </p>
        </div>
      )}
    </AppLayout>
  );
}
