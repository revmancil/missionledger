/**
 * First-party campaign tracking: remembers how someone first and last arrived, and counts
 * visits to our own marketing pages. Nothing goes to an outside analytics service, and
 * nothing happens for browsers that ask not to be tracked.
 */
const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
const KEY = "ml_attribution";
const FIELDS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "ref"] as const;

type Touch = Record<string, string>;
export interface Attribution {
  visitorId: string;
  first: Touch | null;
  last: Touch | null;
}

const optedOut = () =>
  navigator.doNotTrack === "1" || (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl === true;

function read(): Attribution | null {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? "null");
    return stored?.visitorId ? stored : null;
  } catch {
    return null;
  }
}

/** What this arrival says about where it came from. Null for internal or direct navigation. */
function currentTouch(): Touch | null {
  const params = new URLSearchParams(window.location.search);
  const touch: Touch = {};
  for (const field of FIELDS) {
    const value = params.get(field) ?? (field === "ref" ? params.get("partner") : null);
    if (value) touch[field] = value.slice(0, 120);
  }
  if (document.referrer) {
    try {
      const from = new URL(document.referrer);
      // Only the site and page: another site's query string is none of our business.
      if (from.host !== window.location.host) touch.referrer = `${from.origin}${from.pathname}`.slice(0, 300);
    } catch {
      /* ignore */
    }
  }
  return Object.keys(touch).length ? { ...touch, at: new Date().toISOString() } : null;
}

export function captureAttribution(): Attribution | null {
  if (optedOut()) return null;
  try {
    const stored = read();
    const touch = currentTouch();
    const next: Attribution = {
      visitorId: stored?.visitorId ?? crypto.randomUUID(),
      // First touch is written once, on the first visit, even if that visit was direct.
      first: stored ? stored.first : touch,
      last: touch ?? stored?.last ?? null,
    };
    localStorage.setItem(KEY, JSON.stringify(next));
    return next;
  } catch {
    return null; // storage blocked: simply don't track
  }
}

export const getAttribution = (): Attribution | null => (optedOut() ? null : read());

export function trackVisit(page: string): void {
  const a = captureAttribution();
  if (!a) return;
  fetch(`${BASE}/api/marketing/visit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ visitorId: a.visitorId, page, touch: a.last }),
    keepalive: true,
  }).catch(() => {});
}
