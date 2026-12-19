import { ArrowRight, Sparkles } from "lucide-react";
import { Link } from "wouter";
import { FOUNDING } from "@workspace/pricing";
import { useFounding } from "./useFounding";

/** Promotes the program on other marketing pages, only while it can actually be joined. */
export function FoundingBanner() {
  const { open, data } = useFounding();
  if (!open || !data?.remaining) return null;
  return (
    <div className="border-b border-primary/20 bg-primary/5">
      <Link
        href={FOUNDING.path}
        className="mx-auto flex max-w-7xl flex-wrap items-center justify-center gap-x-2 gap-y-1 px-5 py-2.5 text-center text-sm font-medium text-foreground hover:underline"
      >
        <Sparkles className="h-4 w-4 text-primary" aria-hidden />
        <span>
          {FOUNDING.name}: introductory pricing for your first year. {data.remaining} of {data.capacity} places left.
        </span>
        <span className="inline-flex items-center gap-1 font-semibold text-primary">
          See the offer <ArrowRight className="h-3.5 w-3.5" aria-hidden />
        </span>
      </Link>
    </div>
  );
}
