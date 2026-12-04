/**
 * Branding for the homeowner experience (dashboards + value emails). This is
 * the Roland Team brand, shared with the marketing site —
 * the homeowner engine is aimed at the full database, not just luxury buyers.
 * Contact details are shared with the marketing site config; the name,
 * positioning, and public base URL differ.
 */
import { site } from "@/lib/site";

/**
 * The homeowner engine's home. Every email link, dashboard, portal invite and
 * FUB "Home Dashboard" link lives here. Deliberately NOT site.url: that is the
 * rolandluxury.com marketing site, and homeowners should never land on it.
 */
export const HOMEOWNER_ORIGIN = "https://home.therolandteam.com";

/**
 * Resolve the public origin for homeowner links. Uses HOMEOWNER_BASE_URL when
 * it's set to a real http(s) origin, otherwise HOMEOWNER_ORIGIN. Defensive on
 * purpose: a blank/whitespace value, or one that isn't a valid absolute URL,
 * falls back to the homeowner host — never to the luxury site.
 */
function resolveBaseUrl(): string {
  const raw = (process.env.HOMEOWNER_BASE_URL ?? "").trim();
  if (!raw) return HOMEOWNER_ORIGIN;
  const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const u = new URL(candidate);
    if (u.protocol !== "http:" && u.protocol !== "https:") return HOMEOWNER_ORIGIN;
    return u.origin;
  } catch {
    return HOMEOWNER_ORIGIN;
  }
}

export const homeownerBrand = {
  name: "The Roland Team",
  legalName: "The Roland Team | LPT Realty",
  founder: site.founder,
  founderPhoto: site.founderPhoto,
  /**
   * The Roland Team's main line. NOT site.phone — that is the rolandluxury.com
   * tracking number and must stay on the luxury site. Every homeowner email,
   * dashboard, unsubscribe page and client-portal card reads this.
   * HOMEOWNER_PHONE overrides it (e.g. a dedicated call-tracking number for the
   * email channel) without a code change.
   */
  phone: (process.env.HOMEOWNER_PHONE ?? "").trim() || "(702) 830-9366",
  email: site.email,
  brokerage: site.brokerage,
  /**
   * Public origin these pages are served from — used to build absolute links in
   * dashboards and emails. Defaults to the main site origin (dashboards already
   * live at /dashboard/<token> there and it always resolves).
   *
   * To move dashboards to a dedicated subdomain (e.g. home.therolandteam.com):
   * add that domain in Vercel + a CNAME in DNS, confirm it loads, and ONLY THEN
   * set HOMEOWNER_BASE_URL to it. The env var is read here via resolveBaseUrl()
   * — so the switch happens the moment the domain is live, with no code change,
   * and an unset/blank value can never point links at a dead host.
   */
  baseUrl: resolveBaseUrl(),
} as const;

/**
 * Physical postal address printed in every commercial homeowner email footer.
 * CAN-SPAM requires a valid physical postal address in each one; a brand name
 * alone ("The Roland Team | LPT Realty") does not satisfy it.
 *
 * There is deliberately NO fallback. This used to default to the office street
 * address from site.ts, which is the failure mode that matters: the lease on
 * that suite ends, the env var is still unset, and every email keeps printing
 * an address the team no longer occupies — silently, and wrongly, for as long
 * as nobody notices. An unset value now blocks the send instead (see
 * postalAddressBlock), which is the safe direction to fail.
 *
 * Set HOMEOWNER_POSTAL_ADDRESS, or the shared POSTAL_ADDRESS when a second
 * engine mails from the same program, to a mailing address the team actually
 * receives mail at. A PO box or private mailbox is exactly what CAN-SPAM
 * contemplates and is fine here.
 */
export function postalAddress(): string {
  return (
    (process.env.HOMEOWNER_POSTAL_ADDRESS ?? "").trim() ||
    (process.env.POSTAL_ADDRESS ?? "").trim()
  );
}

export const POSTAL_ADDRESS_MISSING =
  "no postal address configured — set HOMEOWNER_POSTAL_ADDRESS (CAN-SPAM requires a physical address in every commercial email)";

/**
 * null when a commercial email may go out, else the reason it must not. Every
 * homeowner send runs through this; see sendBlock() in ./email.
 */
export function postalAddressBlock(): string | null {
  return postalAddress() ? null : POSTAL_ADDRESS_MISSING;
}

/**
 * The address as a footer renders it. Sends are already gated, so an unset
 * value only reaches a template through a preview or a dry run — where a loud
 * placeholder is far more useful than a footer that quietly loses a line.
 */
export function footerAddress(): string {
  return postalAddress() || "[POSTAL ADDRESS NOT SET]";
}

export function dashboardUrl(token: string): string {
  return `${homeownerBrand.baseUrl.replace(/\/$/, "")}/dashboard/${token}`;
}

/**
 * Single source of truth for the From header on EVERY email we send (value
 * digest, welcome, cash offer, guides, rebate, agent alerts, internal reports).
 * Driven entirely by one env var — HOMEOWNER_FROM_EMAIL — so moving the whole
 * program to a dedicated sending subdomain (e.g. "Mike Roland
 * <mike@mail.therolandteam.com>") is a Vercel env change with no code edit.
 * Defaults to the personal sender on the verified root domain.
 */
export const DEFAULT_FROM_EMAIL = `${homeownerBrand.founder} <${homeownerBrand.email}>`;
export function homeownerFrom(): string {
  return (process.env.HOMEOWNER_FROM_EMAIL ?? "").trim() || DEFAULT_FROM_EMAIL;
}

/** Absolute one-click (RFC 8058) unsubscribe URL for a homeowner token. */
export function unsubscribeUrl(token: string): string {
  return `${homeownerBrand.baseUrl.replace(/\/$/, "")}/api/dashboard/unsubscribe?token=${encodeURIComponent(token)}`;
}

/** The mailbox a `List-Unsubscribe: mailto:` points at. Defaults to the reply
 * inbox; point HOMEOWNER_UNSUB_MAILTO at a monitored/auto-processing address to
 * fully automate mailto opt-outs. */
function unsubMailto(): string {
  return (process.env.HOMEOWNER_UNSUB_MAILTO ?? "").trim() || homeownerBrand.email;
}

/**
 * RFC 8058 List-Unsubscribe headers for a tokened recurring email: a `mailto`
 * AND the https one-click URL, plus List-Unsubscribe-Post so Gmail/Yahoo show a
 * native one-click control. Their absence on marketing mail is a negative
 * deliverability signal; the https POST handler lives on the unsubscribe route.
 */
export function listUnsubscribeHeaders(token: string): Record<string, string> {
  return {
    "List-Unsubscribe": `<mailto:${unsubMailto()}?subject=unsubscribe>, <${unsubscribeUrl(token)}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}

/** List-Unsubscribe for a token-less transactional email (guide / rebate / cash-
 * offer ack): `mailto` only — there's no subscriber token to one-click, but the
 * header still satisfies providers and gives recipients an out. */
export function listUnsubscribeMailtoHeaders(): Record<string, string> {
  return { "List-Unsubscribe": `<mailto:${unsubMailto()}?subject=unsubscribe>` };
}
