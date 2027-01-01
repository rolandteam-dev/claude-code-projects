/**
 * HomeAlerts v1 branding and public origins.
 *
 * Listing and search links land on AgentLoft (therolandteam.com). Seller
 * hand-raises land on the homeowner host. The From address is always on
 * mail.therolandteam.com so the warm-up domain stays aligned.
 *
 * Internal env names, table names, and module paths stay on the original
 * Ruuster identifiers so the live warm-up is not disrupted.
 */
import { homeownerBrand } from "@/lib/homeowners/brand";
import { readPostalAddress } from "@/lib/engine/postal";

export const RUUSTER_FROM_ADDRESS = "alerts@mail.therolandteam.com";
export const RUUSTER_FALLBACK_FROM_NAME = "Mike Roland";
export const RUUSTER_FALLBACK_REPLY_TO = "mike@therolandteam.com";
export const RUUSTER_LICENSE = "NV License #S.0177048";
export const RUUSTER_LEGAL_NAME = "The Roland Team | LPT Realty";
export const AGENTLOFT_ORIGIN = "https://therolandteam.com";
export const HOMEOWNER_SELLER_ORIGIN = "https://home.therolandteam.com";
export const HOME_ALERTS_UTM_SOURCE = "home-alerts";
export const HOME_ALERTS_UTM_MEDIUM = "email";
export const HOME_ALERTS_UTM_CAMPAIGN = "home-alerts";
export const HOME_ALERTS_CLICK_PATH = "/api/home-alerts/go";
export const HOME_ALERTS_UNSUBSCRIBE_PATH = "/api/home-alerts/unsubscribe";

/** Stamp HomeAlerts email UTMs onto an absolute URL, keeping any existing query. */
export function withHomeAlertsUtm(href: string): string {
  const url = new URL(href);
  url.searchParams.set("utm_source", HOME_ALERTS_UTM_SOURCE);
  url.searchParams.set("utm_medium", HOME_ALERTS_UTM_MEDIUM);
  url.searchParams.set("utm_campaign", HOME_ALERTS_UTM_CAMPAIGN);
  return url.toString();
}

/** Repo IDX disclaimer, used until RUUSTER_IDX_DISCLAIMER is set to the approved string. */
export const DEFAULT_IDX_DISCLAIMER =
  "Listing data courtesy of Las Vegas REALTORS® (GLVAR). The data relating to real estate for sale comes in part from the Internet Data Exchange (IDX) program of the Las Vegas REALTORS® MLS. Information is deemed reliable but not guaranteed. All properties are subject to prior sale, change, or withdrawal. Equal Housing Opportunity.";

export function ruusterFromAddress(env: NodeJS.ProcessEnv = process.env): string {
  return (env.RUUSTER_FROM_EMAIL ?? "").trim() || RUUSTER_FROM_ADDRESS;
}

export function ruusterBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env.RUUSTER_BASE_URL ?? env.HOMEOWNER_BASE_URL ?? "").trim();
  if (raw) {
    try {
      const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
      if (url.protocol === "http:" || url.protocol === "https:") return url.origin;
    } catch {
      // fall through to the homeowner host
    }
  }
  return homeownerBrand.baseUrl.replace(/\/$/, "") || "https://home.therolandteam.com";
}

export function idxDisclaimer(env: NodeJS.ProcessEnv = process.env): string {
  return (env.RUUSTER_IDX_DISCLAIMER ?? "").trim() || DEFAULT_IDX_DISCLAIMER;
}

export function postalForFooter(env: NodeJS.ProcessEnv = process.env): string {
  return readPostalAddress(env);
}

export function listingUrl(mlsNumber: string): string {
  return withHomeAlertsUtm(`${AGENTLOFT_ORIGIN}/home/${encodeURIComponent(mlsNumber.trim())}`);
}

export function searchUrl(criteria: { cities: string[] }): string {
  const cities = criteria.cities.map((city) => city.trim().toLowerCase());
  if (cities.length === 1 && cities[0] === "henderson") {
    return withHomeAlertsUtm(`${AGENTLOFT_ORIGIN}/henderson-nv-real-estate`);
  }
  if (cities.length === 1 && cities[0] === "las vegas") {
    return withHomeAlertsUtm(`${AGENTLOFT_ORIGIN}/las-vegas-real-estate`);
  }
  return withHomeAlertsUtm(`${AGENTLOFT_ORIGIN}/homes`);
}

export function sellerUrl(): string {
  return withHomeAlertsUtm(`${HOMEOWNER_SELLER_ORIGIN}/home-value`);
}
