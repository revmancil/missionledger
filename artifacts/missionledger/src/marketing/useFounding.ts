import { useEffect, useState } from "react";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

export interface FoundingAvailability {
  status: "NOT_OPEN" | "ACTIVE" | "PAUSED" | "FULL" | "CLOSED";
  capacity: number;
  /** Only while the program is active. */
  remaining: number | null;
}

/**
 * The real number of places, or nothing. When it can't be read, pages show a neutral
 * message: never an estimate or a remembered figure.
 */
export function useFounding() {
  const [state, setState] = useState<{ loading: boolean; data: FoundingAvailability | null }>({ loading: true, data: null });

  useEffect(() => {
    const abort = new AbortController();
    fetch(`${BASE}/api/founding/availability`, { signal: abort.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => setState({ loading: false, data: data && typeof data.status === "string" ? data : null }))
      .catch(() => { if (!abort.signal.aborted) setState({ loading: false, data: null }); });
    return () => abort.abort();
  }, []);

  const { data } = state;
  return {
    ...state,
    /** Founding prices may be advertised. */
    open: data?.status === "ACTIVE",
    /** The program is over, so pages show standard pricing and say so. */
    ended: data?.status === "FULL" || data?.status === "CLOSED",
  };
}
