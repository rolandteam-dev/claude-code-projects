/**
 * Resolve a HomeAlerts listing click to a live AgentLoft page that keeps UTMs.
 *
 * therolandteam.com accepts /home/{MLS} and 301s to the address slug, but the
 * Location header drops the query string. GA4 then sees a direct visit.
 * Follow that redirect here and stamp the HomeAlerts UTMs onto the final path.
 */
import { AGENTLOFT_ORIGIN, listingUrl, withHomeAlertsUtm } from "./brand";

const LISTING_PATH = /^\/home\/[a-z0-9-]+$/i;

function allowedHost(hostname: string): boolean {
  return hostname === "therolandteam.com" || hostname === "www.therolandteam.com";
}

export async function resolveAgentLoftListingUrl(
  mlsNumber: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const mls = mlsNumber.trim();
  const fallback = withHomeAlertsUtm(`${AGENTLOFT_ORIGIN}/homes`);
  if (!mls) return fallback;

  const probe = `${AGENTLOFT_ORIGIN}/home/${encodeURIComponent(mls)}`;
  try {
    const res = await fetchImpl(probe, {
      method: "GET",
      redirect: "manual",
      headers: {
        accept: "text/html",
        "user-agent": "Mozilla/5.0 (compatible; TheRolandTeamHomeAlerts/1.0)",
      },
      signal: AbortSignal.timeout(2500),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (location) {
        const dest = new URL(location, AGENTLOFT_ORIGIN);
        if (allowedHost(dest.hostname) && LISTING_PATH.test(dest.pathname)) {
          return withHomeAlertsUtm(`${AGENTLOFT_ORIGIN}${dest.pathname}`);
        }
      }
    }
    if (res.status === 200) return listingUrl(mls);
  } catch {
    // Fall through to the search page, which keeps UTMs.
  }
  return fallback;
}
