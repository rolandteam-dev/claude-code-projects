/**
 * Which email a Resend click came from, and how that click lands in Follow Up Boss.
 *
 * Every customer send stamps `email_kind` on the Resend message. The webhook
 * reads that tag and does not guess from the subject. Mail sent before the tag
 * existed can still be labeled when the clicked URL is one of a guide's own
 * PDF or read-online links.
 */
import { guideEmailKind, guideOffers, type GuideOffer } from "@/content/guideOffers";
import { HOME_ALERTS_CLICK_PATH, HOME_ALERTS_UNSUBSCRIBE_PATH } from "@/lib/ruuster/brand";

export const EMAIL_KIND_TAG = "email_kind";

export type EmailClickKind =
  | "home-value"
  | "cash-offer"
  | "rebate"
  | "home-alerts"
  | "agent-lead-confirm"
  | "internal"
  | `guide-${string}`;

export type EmailClickSpec = {
  skip: boolean;
  type: string;
  source: string;
  tags: string[];
  label: string;
};

const HOME_VALUE_CLICK: EmailClickSpec = {
  skip: false,
  type: "General Inquiry",
  source: "Home Value Email",
  tags: ["Homeowner Activity", "Email Click"],
  label: "Clicked through from a home value email",
};

const GENERIC_GUIDE_CLICK: EmailClickSpec = {
  skip: false,
  type: "General Inquiry",
  source: "Guide Email",
  tags: ["Email Click"],
  label: "Clicked a guide email",
};

const OTHER_CLICKS: Record<string, EmailClickSpec> = {
  "cash-offer": {
    skip: false,
    type: "General Inquiry",
    source: "Cash Offer Email",
    tags: ["Homeowner Activity", "Email Click"],
    label: "Clicked through from a cash-offer email",
  },
  rebate: {
    skip: false,
    type: "General Inquiry",
    source: "New Construction Rebate Email",
    tags: ["Email Click"],
    label: "Clicked through from a new construction rebate email",
  },
  "home-alerts": {
    skip: false,
    type: "General Inquiry",
    source: "HomeAlerts Email",
    tags: ["Email Click"],
    label: "Clicked through from a HomeAlerts email",
  },
  "agent-lead-confirm": {
    skip: false,
    type: "General Inquiry",
    source: "Agent Welcome Email",
    tags: ["Email Click"],
    label: "Clicked through from an agent welcome email",
  },
  internal: {
    skip: true,
    type: "General Inquiry",
    source: "Internal Email",
    tags: [],
    label: "Internal email click",
  },
};

export function resendEmailKindTags(kind: string): { name: string; value: string }[] {
  return [{ name: EMAIL_KIND_TAG, value: kind }];
}

export function guideClickSpec(offer: GuideOffer): EmailClickSpec {
  return {
    skip: false,
    type: "General Inquiry",
    source: `${offer.name} Guide Email`,
    tags: ["Email Click"],
    label: `Clicked the ${offer.name} guide download (${offer.emailSubject} email)`,
  };
}

export function emailClickSpec(kind: string | undefined): EmailClickSpec {
  if (!kind || kind === "home-value") return HOME_VALUE_CLICK;
  if (kind.startsWith("guide-")) {
    const offer = guideOffers.find((item) => guideEmailKind(item.slug) === kind);
    if (offer) return guideClickSpec(offer);
    return GENERIC_GUIDE_CLICK;
  }
  return OTHER_CLICKS[kind] ?? {
    skip: false,
    type: "General Inquiry",
    source: "Email",
    tags: ["Email Click"],
    label: "Clicked a link in an email",
  };
}

function tagValue(tags: unknown): string | undefined {
  if (!tags) return undefined;
  if (Array.isArray(tags)) {
    const hit = tags.find(
      (item) => item && typeof item === "object" && (item as { name?: string }).name === EMAIL_KIND_TAG,
    ) as { value?: unknown } | undefined;
    return typeof hit?.value === "string" ? hit.value.trim() : undefined;
  }
  if (typeof tags === "object") {
    const value = (tags as Record<string, unknown>)[EMAIL_KIND_TAG];
    return typeof value === "string" ? value.trim() : undefined;
  }
  return undefined;
}

function destinationKey(href: string): string | null {
  try {
    const url = new URL(href);
    const id = url.searchParams.get("id");
    if (id && /(?:^|\.)drive\.google\.com$/i.test(url.hostname)) return `drive:${id}`;
    return `${url.origin}${url.pathname}`.replace(/\/$/, "").toLowerCase();
  } catch {
    return null;
  }
}

function guideKindFromLink(link: string): string | undefined {
  const key = destinationKey(link);
  if (!key) return undefined;
  for (const offer of guideOffers) {
    for (const dest of [...offer.pdfUrls, ...offer.readUrls]) {
      if (destinationKey(dest) === key) return guideEmailKind(offer.slug);
    }
  }
  return undefined;
}

function looksLikeGuideClick(link: string): boolean {
  try {
    const url = new URL(link);
    if (/(?:^|\.)guide\.therolandteam\.com$/i.test(url.hostname)) return true;
    if (guideOffers.some((offer) => url.pathname === offer.landingPath || url.pathname.startsWith(`${offer.landingPath}/`))) {
      return true;
    }
    if (/(?:^|\.)drive\.google\.com$/i.test(url.hostname) && url.searchParams.get("id")) return true;
    if (/\/guides\/[^/]+\.pdf$/i.test(url.pathname)) return true;
  } catch {
    if (/guide\.therolandteam\.com/i.test(link) || /drive\.google\.com/i.test(link)) return true;
  }
  return false;
}

function homeAlertsKindFromLink(link: string): string | undefined {
  try {
    const path = new URL(link).pathname;
    if (path === HOME_ALERTS_CLICK_PATH || path.startsWith(`${HOME_ALERTS_CLICK_PATH}/`)) return "home-alerts";
    if (path === "/api/ruuster/go" || path.startsWith("/api/ruuster/go/")) return "home-alerts";
  } catch {
    if (link.includes(HOME_ALERTS_CLICK_PATH) || link.includes("/api/ruuster/go")) return "home-alerts";
  }
  return undefined;
}

/** Prefer the send-time tag. Fall back to a known guide or HomeAlerts URL. */
export function emailKindFromClick(input: {
  tags?: unknown;
  link?: string;
}): string {
  const tagged = tagValue(input.tags);
  if (tagged) return tagged;
  const link = (input.link ?? "").trim();
  if (link) {
    const guide = guideKindFromLink(link);
    if (guide) return guide;
    if (looksLikeGuideClick(link)) return "guide-unknown";
    const alerts = homeAlertsKindFromLink(link);
    if (alerts) return alerts;
  }
  return "home-value";
}

export function isNavigationEmailClick(link: string): boolean {
  return (
    /followupboss\.com/i.test(link) ||
    /\/api\/dashboard\/unsubscribe/i.test(link) ||
    link.includes(HOME_ALERTS_UNSUBSCRIBE_PATH) ||
    /\/api\/ruuster\/unsubscribe/i.test(link)
  );
}
