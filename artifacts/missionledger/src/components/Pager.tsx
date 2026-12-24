import { useState } from "react";
import { Button } from "@/components/ui/button";

/**
 * One page of a long list. Years of history is thousands of lines, and drawing them all at once
 * freezes the browser. Totals and balances should still be worked out over the whole list.
 * The page returns to the first one whenever `resetKey` changes (a new search, filter or record).
 */
export function usePaged<T>(items: T[], size: number, resetKey = "") {
  const [state, setState] = useState({ page: 0, key: resetKey });
  if (state.key !== resetKey) setState({ page: 0, key: resetKey });
  const pageCount = Math.max(1, Math.ceil(items.length / size));
  const page = Math.min(state.key === resetKey ? state.page : 0, pageCount - 1);
  return {
    visible: items.slice(page * size, (page + 1) * size),
    total: items.length,
    size,
    page,
    pageCount,
    setPage: (next: number) => setState({ page: next, key: resetKey }),
  };
}

export function Pager({ paged }: { paged: Omit<ReturnType<typeof usePaged>, "visible"> }) {
  const { total, size, page, pageCount, setPage } = paged;
  if (total <= size) return null;
  const last = pageCount - 1;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs text-muted-foreground">
      <span>
        {(page * size + 1).toLocaleString()}–{Math.min(total, (page + 1) * size).toLocaleString()} of {total.toLocaleString()}
      </span>
      <div className="flex gap-1">
        <Button type="button" size="sm" variant="outline" disabled={page === 0} onClick={() => setPage(0)}>First</Button>
        <Button type="button" size="sm" variant="outline" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</Button>
        <Button type="button" size="sm" variant="outline" disabled={page >= last} onClick={() => setPage(page + 1)}>Next</Button>
        <Button type="button" size="sm" variant="outline" disabled={page >= last} onClick={() => setPage(last)}>Last</Button>
      </div>
    </div>
  );
}
