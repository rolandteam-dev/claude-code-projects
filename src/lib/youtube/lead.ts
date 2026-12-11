/**
 * YouTube relocation lead. Validates the form, then posts one Follow Up Boss
 * event through sendFubLead (same auth and X-System headers as the agent
 * forms). Source is always "YouTube". No assignedUserId, so FUB routes the
 * person the same way it routes any other unassigned website registration.
 *
 * The UTM query and the video id ride on the event: pageUrl, person.sourceUrl,
 * the campaign object, and the note. Tests mock fetch. This module never
 * chooses a production key of its own.
 */
import { sendFubLead, type FubLead } from "@/lib/fub";
import { sendGuideEmail } from "@/lib/guides/email";
import {
  PINNED_VIDEO_ID,
  YOUTUBE_CANONICAL,
  YOUTUBE_ORIGIN,
  YOUTUBE_FUB_SOURCE,
  YOUTUBE_FUB_TAGS,
  timelineOptions,
  youtubeErrors,
} from "@/content/youtubeRelocation";

const VIDEO_ID = /^[A-Za-z0-9_-]{6,20}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"] as const;

export type YoutubeLeadBody = {
  firstName?: unknown;
  lastName?: unknown;
  email?: unknown;
  phone?: unknown;
  timeline?: unknown;
  moveFrom?: unknown;
  consent?: unknown;
  company?: unknown;
  video?: unknown;
  page?: unknown;
};

export type PreparedYoutubeLead = {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  timeline: string;
  moveFrom: string;
  videoId: string;
  pageUrl: string;
  utm: Partial<Record<(typeof UTM_KEYS)[number], string>>;
};

const clean = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

function hostAllowed(host: string): boolean {
  const h = host.toLowerCase();
  return (
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "therolandteam.com" ||
    h.endsWith(".therolandteam.com") ||
    h.endsWith(".vercel.app")
  );
}

/** https page on a host we serve. Anything else is dropped, not stored. */
export function allowedPageUrl(raw: string): string {
  if (!raw || raw.length > 2000) return "";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "";
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1"))) {
    return "";
  }
  if (!hostAllowed(url.hostname)) return "";
  return url.toString();
}

function utmValue(raw: string | null): string {
  if (!raw) return "";
  const v = raw.trim().replace(/[\r\n]+/g, " ").slice(0, 120);
  return v;
}

function readUtm(pageUrl: string): PreparedYoutubeLead["utm"] {
  const out: PreparedYoutubeLead["utm"] = {};
  if (!pageUrl) return out;
  const params = new URL(pageUrl).searchParams;
  for (const key of UTM_KEYS) {
    const v = utmValue(params.get(key));
    if (v) out[key] = v;
  }
  return out;
}

function videoFrom(pageUrl: string, explicit: string): string {
  if (pageUrl) {
    const v = new URL(pageUrl).searchParams.get("v") ?? "";
    if (VIDEO_ID.test(v)) return v;
  }
  if (VIDEO_ID.test(explicit)) return explicit;
  return PINNED_VIDEO_ID;
}

export function prepareYoutubeLead(
  input: YoutubeLeadBody,
):
  | { ok: true; skipped: true }
  | { ok: true; skipped: false; lead: PreparedYoutubeLead }
  | { ok: false; status: 400; error: string } {
  // Bots fill the hidden field. Pretend it worked and write nothing.
  if (clean(input.company, 200)) return { ok: true, skipped: true };

  const firstName = clean(input.firstName, 80);
  const lastName = clean(input.lastName, 80);
  const email = clean(input.email, 200).toLowerCase();
  const phone = clean(input.phone, 40);
  if (!firstName) return { ok: false, status: 400, error: youtubeErrors.firstName };
  if (!lastName) return { ok: false, status: 400, error: youtubeErrors.lastName };
  if (!EMAIL.test(email)) return { ok: false, status: 400, error: youtubeErrors.email };
  if (phone.replace(/\D/g, "").length < 10) return { ok: false, status: 400, error: youtubeErrors.phone };
  if (input.consent !== true) return { ok: false, status: 400, error: youtubeErrors.consent };

  const timelineRaw = clean(input.timeline, 40);
  const timeline = (timelineOptions as readonly string[]).includes(timelineRaw) ? timelineRaw : "";
  const moveFrom = clean(input.moveFrom, 80).replace(/[\r\n]+/g, " ");
  const pageUrl = allowedPageUrl(clean(input.page, 2000));

  return {
    ok: true,
    skipped: false,
    lead: {
      firstName,
      lastName,
      email,
      phone,
      timeline,
      moveFrom,
      videoId: videoFrom(pageUrl, clean(input.video, 20)),
      pageUrl,
      utm: readUtm(pageUrl),
    },
  };
}

/** The lead sendFubLead will post. No assignee: FUB's own lead flow routes it. */
export function youtubeFubLead(lead: PreparedYoutubeLead): FubLead {
  const pageUrl = lead.pageUrl || YOUTUBE_CANONICAL;
  const utmLine = UTM_KEYS.filter((key) => lead.utm[key]).map((key) => `${key}=${lead.utm[key]}`).join(" ");
  const message = [
    "Requested both relocation guides from the YouTube landing page.",
    lead.timeline ? `Timeline: ${lead.timeline}` : "",
    lead.moveFrom ? `Moving from: ${lead.moveFrom}` : "",
    "Channel: YouTube",
    `From video: https://youtu.be/${lead.videoId}`,
    utmLine ? `UTM: ${utmLine}` : "",
    `Page: ${pageUrl}`,
  ]
    .filter(Boolean)
    .join("\n");

  const campaign: NonNullable<FubLead["campaign"]> = {
    source: lead.utm.utm_source || "youtube",
    content: lead.videoId,
  };
  if (lead.utm.utm_medium) campaign.medium = lead.utm.utm_medium;
  if (lead.utm.utm_campaign) campaign.campaign = lead.utm.utm_campaign;
  if (lead.utm.utm_term) campaign.term = lead.utm.utm_term;
  // campaign.content stays the video id. utm_content, when present, stays in the note.

  return {
    firstName: lead.firstName,
    lastName: lead.lastName,
    email: lead.email,
    phone: lead.phone,
    type: "Registration",
    source: YOUTUBE_FUB_SOURCE,
    tags: [...YOUTUBE_FUB_TAGS],
    message,
    pageUrl,
    sourceUrl: pageUrl,
    campaign,
  };
}

type GuideMailer = typeof sendGuideEmail;

/**
 * After the CRM write succeeds, email both guides. A mail failure, including a
 * throw, never turns a saved lead into an error. Logs carry a Resend id only,
 * never the address.
 */
async function emailGuides(
  lead: PreparedYoutubeLead,
  sendGuides: GuideMailer,
): Promise<void> {
  try {
    const mail = await sendGuides({
      email: lead.email,
      firstName: lead.firstName,
      askedAt: YOUTUBE_ORIGIN,
    });
    if (mail.sent && mail.id) console.info("youtube-lead: guide email sent", { id: mail.id });
    else if (mail.id) console.error("youtube-lead: guide email not sent", { id: mail.id });
    else console.error("youtube-lead: guide email not sent");
  } catch {
    console.error("youtube-lead: guide email threw");
  }
}

export async function submitYoutubeLead(
  input: YoutubeLeadBody,
  sendGuides: GuideMailer = sendGuideEmail,
): Promise<{ ok: true; skipped: boolean } | { ok: false; status: number; error: string }> {
  const prepared = prepareYoutubeLead(input);
  if (!prepared.ok) return prepared;
  if (prepared.skipped) return { ok: true, skipped: true };

  const crm = await sendFubLead(youtubeFubLead(prepared.lead));
  if (!crm.sent) return { ok: false, status: 502, error: youtubeErrors.crm };
  await emailGuides(prepared.lead, sendGuides);
  return { ok: true, skipped: false };
}
