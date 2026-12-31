import { createHmac, timingSafeEqual } from "crypto";
import { sendHomeownerActivity } from "@/lib/homeowners/fubActivity";
import { isNavigationEmailClick } from "@/lib/email/clickKind";
import { forwardEmailClick } from "@/lib/email/forwardClick";
import { homeownerStore } from "@/lib/homeowners/store";
import { ruusterStore } from "@/lib/ruuster/store";
import { isHomeAlertsResendEvent } from "@/lib/ruuster/signals";

export const runtime = "nodejs";

/**
 * Resend → our side: suppression + real engagement.
 *
 * SUPPRESSION (deliverability protection). A hard BOUNCE or a spam COMPLAINT
 * means stop mailing this address, now:
 *   • locally we flip the homeowner to unsubscribed (the value digest and the
 *     seller path both gate on `subscribed`), so the recurring send drops them, and
 *   • we tag the existing FUB contact "Bounced" / "Unsubscribed" (plus a note)
 *     so an agent sees why we went quiet and the FUB suppression sync keeps
 *     every system aligned. HomeAlerts bounce and complaint totals, which
 *     drive that program's auto-pause, count only mail tagged
 *     email_kind=home-alerts or sent from the HomeAlerts domain. Other
 *     products still suppress the address. This does not create a FUB event.
 *     An event would text the team a lead alert ("Email Deliverability") for a
 *     bounce or a spam report, which is not a new lead. If Follow Up Boss has no person
 *     with that email, the tag is skipped; local suppression still stands.
 * Repeatedly mailing dead/complaining addresses is the fastest way to sink a
 * young sending domain for everyone, so this is the most important signal here.
 * Transient bounces (mailbox full, greylisting) are recoverable and ignored.
 *
 * ENGAGEMENT. A CLICK on a content link is genuine interest, so it is forwarded
 * to FUB as an event on the recipient's record and reaches the agents' calling
 * filters. The event source, description, and tags come from the `email_kind`
 * tag stamped on the Resend message at send time (home value, a named guide,
 * rebate, HomeAlerts, …), not from the subject line. An OPEN is NOT engagement
 * — forwarding every open created a CRM notification each time a mail client
 * merely rendered (or pre-fetched) the message — so opens, and all other
 * non-suppression/non-click events, are acknowledged and dropped. Navigation
 * clicks are dropped too, because they are not interest in the property:
 *   • the agent-alert "Open in Follow Up Boss" button (a followupboss.com link the
 *     assigned AGENT taps, not the homeowner), and
 *   • the unsubscribe link (handled by its own route; never a buying signal).
 * Internal mail (agent alerts, daily reports) is tagged `internal` and is not
 * forwarded.
 *
 * SECURITY: this endpoint is public and writes to the CRM + the store, so it
 * refuses everything unless RESEND_WEBHOOK_SECRET is set and the Svix signature
 * checks out. Failing closed is deliberate — an open endpoint here would let
 * anyone forge activity (or suppress a contact) by posting an email address.
 *
 * Set up: Resend → Webhooks → add this URL, subscribe to email.clicked,
 * email.bounced and email.complained (email.opened may be subscribed too — it is
 * safely ignored), then copy the signing secret into RESEND_WEBHOOK_SECRET.
 */

/** Svix signature: base64 HMAC-SHA256 over `${id}.${timestamp}.${body}`. */
function verify(secret: string, id: string, timestamp: string, body: string, header: string): boolean {
  // Secrets are issued as "whsec_<base64>"; the HMAC key is the decoded part.
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  // The header carries one or more space-separated "v1,<sig>" entries.
  return header.split(" ").some((part) => {
    const sig = part.startsWith("v1,") ? part.slice(3) : part;
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  });
}

/** Reject replays of a captured delivery. Svix timestamps are unix seconds. */
function fresh(timestamp: string, toleranceSeconds = 300): boolean {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  return Math.abs(Date.now() / 1000 - ts) <= toleranceSeconds;
}

/**
 * Whether a Resend/SES bounce should permanently suppress the address. SES
 * classifies bounces as Permanent | Transient | Undetermined. Transient
 * (mailbox full, greylisting, timeout) is recoverable, so we keep mailing;
 * everything else — including an unclassified bounce — suppresses, because the
 * whole point is to stop hitting bad addresses that sink the sending domain.
 */
function isHardBounce(bounce?: { type?: string }): boolean {
  const t = (bounce?.type ?? "").trim().toLowerCase();
  return t !== "transient" && t !== "soft";
}

type ResendPayload = {
  type?: string;
  data?: {
    to?: string | string[];
    from?: string;
    subject?: string;
    click?: { link?: string };
    bounce?: { type?: string; subType?: string; message?: string };
    tags?: Record<string, string> | Array<{ name?: string; value?: string }>;
  };
};

export async function POST(req: Request) {
  const secret = process.env.RESEND_WEBHOOK_SECRET;
  if (!secret) {
    return Response.json({ ok: false, error: "webhook not configured" }, { status: 503 });
  }

  const id = req.headers.get("svix-id");
  const timestamp = req.headers.get("svix-timestamp");
  const signature = req.headers.get("svix-signature");
  if (!id || !timestamp || !signature) {
    return Response.json({ ok: false, error: "unsigned" }, { status: 401 });
  }

  const raw = await req.text();
  if (!fresh(timestamp) || !verify(secret, id, timestamp, raw, signature)) {
    return Response.json({ ok: false, error: "bad signature" }, { status: 401 });
  }

  let payload: ResendPayload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return Response.json({ ok: false, error: "invalid json" }, { status: 400 });
  }

  const to = payload.data?.to;
  const email = (Array.isArray(to) ? to[0] : to)?.trim();

  // --- Suppression: hard bounce or spam complaint → stop mailing this address.
  if (payload.type === "email.bounced" || payload.type === "email.complained") {
    if (!email) return Response.json({ ok: true, skipped: "no recipient" });
    const complaint = payload.type === "email.complained";
    if (!complaint && !isHardBounce(payload.data?.bounce)) {
      return Response.json({ ok: true, ignored: "transient bounce" });
    }
    // 1) Local suppression — the digest + seller path both gate on `subscribed`.
    let suppressed = 0;
    const store = homeownerStore();
    try {
      suppressed = (await store.suppressByEmail(email)).matched;
    } catch {
      // A store error must NOT 500 the webhook (Resend would retry-storm). The
      // FUB tag below still records it, and the suppression sync reconciles later.
    }
    try {
      await store.recordEmailSignal(complaint ? "complaint" : "bounce");
    } catch {
      // the pause window can miss one event; suppression above still stands
    }
    try {
      const ruuster = ruusterStore();
      // A hard bounce or complaint means the mailbox is bad, whichever program
      // mailed it, so HomeAlerts still stops. The daily bounce/complaint totals
      // that drive auto-pause count HomeAlerts mail only.
      await ruuster.suppress(email, complaint ? "complaint" : "bounce");
      if (isHomeAlertsResendEvent(payload.data)) {
        await ruuster.recordSignal(complaint ? "complaint" : "bounce");
      }
    } catch {
      // Ruuster suppression is best-effort here; the homeowner path already ran.
    }
    // 2) Reflect onto the existing FUB person (tags + note, no event) so an
    //    agent sees it and the suppression sync has the tag to read. A miss
    //    here must not change the 200 — Resend would retry-storm a 5xx, and
    //    the local unsubscribe above already stopped our own sends.
    const fub = await sendHomeownerActivity(complaint ? "email-complaint" : "email-bounce", { email });
    return Response.json({ ok: true, event: payload.type, suppressed, fub: fub.sent });
  }

  // --- Engagement: only a CLICK is forwarded. Everything else is dropped.
  if (payload.type !== "email.clicked") {
    return Response.json({ ok: true, ignored: payload.type ?? "unknown" });
  }

  // Drop navigation clicks that aren't interest in the property: the agent-alert
  // "Open in Follow Up Boss" button (a followupboss.com link the agent taps) and
  // the unsubscribe link (handled by its own route).
  const link = (payload.data?.click?.link ?? "").trim();
  if (isNavigationEmailClick(link)) {
    return Response.json({ ok: true, ignored: "navigation click" });
  }

  if (!email) return Response.json({ ok: true, skipped: "no recipient" });

  // Kind comes from the Resend tag stamped at send time, not from the subject.
  const result = await forwardEmailClick({
    email,
    subject: payload.data?.subject,
    link,
    tags: payload.data?.tags,
  });
  if (result.reason === "internal email") {
    return Response.json({ ok: true, ignored: "internal email" });
  }
  if (result.reason === "likely scanner") {
    return Response.json({ ok: true, ignored: "likely scanner" });
  }
  // Always 200 on a verified delivery: a non-2xx makes Resend retry, and a CRM
  // outage should not turn into a redelivery storm.
  return Response.json({ ok: true, forwarded: result.sent, reason: result.reason });
}
