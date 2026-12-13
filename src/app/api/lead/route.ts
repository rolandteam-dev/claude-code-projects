import { NextResponse } from "next/server";
import { fubHeaders } from "@/lib/homeowners/fubMap";
import { notifyAssignedAgent } from "@/lib/homeowners/agentAlert";
import { maybeCreateDetailsTask } from "@/lib/homeowners/detailsTask";
import { eventForLeadTags, fubPersonIdFromEvent, notifyGrokbot } from "@/lib/grokbot";
import { intentFromLeadTags, type IntentChannel } from "@/lib/homeowners/intent";
import { recordHomeownerIntent } from "@/lib/homeowners/intentLog";

export const runtime = "nodejs";

/**
 * Lead intake → Follow Up Boss (FUB) Events API.
 * Set FUB_API_KEY in Vercel → Settings → Environment Variables to go live.
 * Until then the endpoint accepts submissions gracefully (queued:false) so
 * the site's forms still work; no lead is stored until the key is present.
 *
 * FUB Events API: https://docs.followupboss.com/reference/events-post
 */
type LeadInput = {
  firstName?: string;
  lastName?: string;
  name?: string; // legacy single-field fallback
  email?: string;
  phone?: string;
  address?: string;
  message?: string;
  type?: string; // e.g. "General Inquiry", "Seller Inquiry", "Property Inquiry"
  tag?: string; // single tag (back-compat)
  tags?: string[] | string; // one or more tags (array or comma-separated)
  source?: string;
  /** Dashboard token, when the ask came from a homeowner dashboard. Not sent to Follow Up Boss. */
  token?: string;
  // Consent checkboxes (FormData sends "on" when checked; absent when not).
  emailConsent?: boolean | string;
  callTextConsent?: boolean | string;
};

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

export async function POST(req: Request) {
  let data: LeadInput | null = null;
  try {
    data = (await req.json()) as LeadInput;
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid request" }, { status: 400, headers: CORS });
  }

  if (!data || (!data.email && !data.phone)) {
    return NextResponse.json({ ok: false, error: "An email or phone is required." }, { status: 400, headers: CORS });
  }

  // Prefer explicit first/last fields; fall back to splitting a single name.
  let firstName = (data.firstName ?? "").trim();
  let lastName = (data.lastName ?? "").trim();
  if (!firstName && !lastName && data.name) {
    const parts = data.name.trim().split(/\s+/);
    firstName = parts[0] ?? "";
    lastName = parts.slice(1).join(" ");
  }

  // Consent capture → CRM tags the team's FUB automations and agents can honor.
  const emailConsent = data.emailConsent === true || data.emailConsent === "on";
  const callTextConsent = data.callTextConsent === true || data.callTextConsent === "on";

  // Merge single `tag` and/or `tags` (array or comma-separated) + consent tags
  // into a unique list.
  const rawTags = [
    ...(Array.isArray(data.tags) ? data.tags : typeof data.tags === "string" ? data.tags.split(",") : []),
    ...(data.tag ? [data.tag] : []),
    ...(emailConsent ? ["Email Opt-In"] : []),
    ...(callTextConsent ? ["Call/Text OK"] : []),
  ].map((t) => String(t).trim());
  const tags = [...new Set(rawTags.filter(Boolean))];

  const address = data.address?.trim();
  const intentAction = intentFromLeadTags(tags);
  const intentChannel: IntentChannel = /dashboard/i.test(data.source ?? "") ? "dashboard" : "page";

  const rememberIntent = async (fubPersonId?: string) => {
    if (!intentAction) return;
    await recordHomeownerIntent({
      action: intentAction,
      channel: intentChannel,
      token: data.token,
      email: data.email,
      phone: data.phone,
      fubPersonId,
      firstName,
      lastName,
      address,
    });
  };

  const key = process.env.FUB_API_KEY;
  if (!key) {
    // CRM not configured yet — don't break the UX; Mike adds the key in Vercel.
    // The local intent log still records a seller ask so Segment Watch can see it.
    await rememberIntent();
    return NextResponse.json({ ok: true, queued: false }, { headers: CORS });
  }

  const body = {
    source: data.source || "Website",
    system: "The Roland Team Website",
    type: data.type || "General Inquiry",
    message: [address ? `Property address: ${address}` : "", data.message || ""].filter(Boolean).join("\n"),
    person: {
      firstName: firstName || undefined,
      lastName: lastName || undefined,
      emails: data.email ? [{ value: data.email }] : [],
      phones: data.phone ? [{ value: data.phone, type: "mobile" }] : [],
      // Structured address so it lands in FUB's address field (not just notes).
      addresses: address ? [{ type: "home", street: address }] : undefined,
      tags,
    },
  };

  try {
    const res = await fetch("https://api.followupboss.com/v1/events", {
      method: "POST",
      headers: fubHeaders(key, { "Content-Type": "application/json" }),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      await rememberIntent();
      return NextResponse.json({ ok: false, error: `CRM error ${res.status}`, detail }, { status: 502, headers: CORS });
    }
    let fubPersonId: string | undefined;
    try {
      fubPersonId = fubPersonIdFromEvent(await res.json());
    } catch {
      fubPersonId = undefined;
    }
    // Hot-intent lead → email the assigned agent directly (off by default; see
    // agentAlert). Awaited but isolated so a notify failure never fails the lead.
    try {
      await notifyAssignedAgent({
        firstName,
        lastName,
        email: data.email,
        phone: data.phone,
        address,
        type: body.type,
        tags,
        message: body.message,
      });
    } catch {
      // never block the lead on the alert
    }
    // Update Home Facts is not a hot-tag email. The Follow Up task for it is
    // rotated between the pond users for every lead, not only pond leads.
    try {
      await maybeCreateDetailsTask({ email: data.email, phone: data.phone, address, tags });
    } catch {
      // never block the lead on the task
    }
    const grokEvent = eventForLeadTags(tags);
    if (grokEvent) {
      await notifyGrokbot({
        event: grokEvent,
        fubPersonId,
        phone: fubPersonId ? undefined : data.phone,
        sourceId: new Date().toISOString().slice(0, 10),
      });
    }
    await rememberIntent(fubPersonId);
    return NextResponse.json({ ok: true, queued: true }, { headers: CORS });
  } catch {
    await rememberIntent();
    return NextResponse.json({ ok: false, error: "Could not reach CRM." }, { status: 502, headers: CORS });
  }
}
