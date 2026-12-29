/**
 * Homeowner activity → Follow Up Boss.
 *
 * The reactivation product only works if what a homeowner does on our side
 * shows up on their FUB record, because that is what moves them into the
 * agents' saved calling filters. Engagement stored only in our own database is
 * invisible to the people who make the calls.
 *
 * Seller signals (dashboard view, repeat viewer, home-value request,
 * unsubscribe, email click) post to FUB's Events API via sendFubLead. Events
 * drive those filters. FUB matches or creates the person from the email on the
 * event, so no stored FUB person id is required — homeowners who arrive through
 * the home-value funnel never have one.
 *
 * email-bounce and email-complaint do NOT create an event. A new event is a
 * lead alert, and Follow Up Boss texts the team ("Lead Alert: …, Email
 * Deliverability") for a hard bounce or a spam report, which is not a new lead.
 * Those two kinds look the person up by email — the same identity the Events
 * API matches on — then merge the existing suppression tags and add a note
 * with the same label. The tags are what cron/fub-suppress-sync and the seller
 * send path read. If no person has that email, we log and skip. Creating a
 * person just to record a bounce would itself text the team.
 *
 * Nothing here throws. CRM trouble must not break a page or the Resend webhook.
 */
import { sendFubLead } from "@/lib/fub";
import { emailClickSpec } from "@/lib/email/clickKind";
import { dashboardUrl } from "./brand";
import { FUB_BASE, fubHeaders } from "./fubMap";
import type { Homeowner } from "./store";

export type HomeownerActivity =
  | "dashboard-view"
  | "repeat-viewer"
  | "home-value-request"
  | "unsubscribe"
  | "email-click"
  | "email-bounce"
  | "email-complaint";

/**
 * How each activity lands in FUB.
 *
 * `type` must be one of FUB's supported event types — an unrecognised type is
 * rejected outright. These are the types already in use elsewhere in this app,
 * so they are known-good. Tags are what the agents' saved filters key on;
 * change them here and the whole app follows.
 */
const ACTIVITY: Record<
  HomeownerActivity,
  { type: string; source: string; tags: string[]; label: string }
> = {
  "dashboard-view": {
    type: "General Inquiry",
    source: "Home Value Dashboard",
    tags: ["Homeowner Activity", "Dashboard View"],
    label: "Viewed their home value dashboard",
  },
  "repeat-viewer": {
    // A warmer signal than a single view — treat as seller intent so it can
    // drive the agents' seller filters and a proactive-call task.
    type: "Seller Inquiry",
    source: "Home Value Dashboard",
    tags: ["Homeowner Activity", "Repeat Viewer"],
    label: "Checked their home value on 3+ days in the last week — actively watching",
  },
  "home-value-request": {
    type: "Seller Inquiry",
    source: "Home Value Request",
    tags: ["Homeowner Activity", "Home Value Request"],
    label: "Requested their home value",
  },
  unsubscribe: {
    type: "General Inquiry",
    source: "Home Value Dashboard",
    tags: ["Homeowner Activity", "Unsubscribed"],
    label: "Unsubscribed from home value updates — do not email",
  },
  "email-click": {
    type: "General Inquiry",
    source: "Home Value Email",
    tags: ["Homeowner Activity", "Email Click"],
    label: "Clicked through from a home value email",
  },
  // Deliverability suppression. The "Bounced" / "Unsubscribed" tags are what the
  // FUB suppression sync (cron/fub-suppress-sync) and the seller send path read
  // to stop mailing a contact. type/source are not sent: an event with source
  // "Email Deliverability" is what texts agents a fake lead alert. The label is
  // written as a person note instead.
  "email-bounce": {
    type: "General Inquiry",
    source: "Email Deliverability",
    tags: ["Homeowner Activity", "Bounced"],
    label: "Email hard-bounced — address undeliverable, suppressed from future sends",
  },
  "email-complaint": {
    type: "General Inquiry",
    source: "Email Deliverability",
    tags: ["Homeowner Activity", "Unsubscribed"],
    label: "Reported our email as spam — suppressed and unsubscribed",
  },
};

/** These two must never become events. An event texts the team a lead alert. */
const NOTE_ONLY: ReadonlySet<HomeownerActivity> = new Set(["email-bounce", "email-complaint"]);

/** One FUB round-trip budget. A hung call must not hold the webhook open. */
const FUB_TIMEOUT_MS = 8000;

/**
 * True when none of `timestamps` falls on today's date (UTC).
 *
 * Dashboard views are the throttle case: a homeowner refreshing their page ten
 * times should be one signal to an agent, not ten, and FUB rate-limits per key.
 * One event per person per day keeps the record readable and the quota intact.
 */
export function isFirstToday(timestamps: string[] | undefined): boolean {
  const today = new Date().toISOString().slice(0, 10);
  return !(timestamps ?? []).some((t) => typeof t === "string" && t.slice(0, 10) === today);
}

/** Send one homeowner activity. Never throws — CRM trouble must not break a page or webhook. */
export async function sendHomeownerActivity(
  activity: HomeownerActivity,
  who: Pick<Homeowner, "email"> & Partial<Homeowner>,
  extra?: string,
  opts?: { emailKind?: string },
): Promise<{ sent: boolean; reason?: string }> {
  if (!who.email) return { sent: false, reason: "missing_email" };
  const a = activity === "email-click" ? emailClickSpec(opts?.emailKind) : ACTIVITY[activity];
  if (activity === "email-click" && "skip" in a && a.skip) return { sent: false, reason: "internal email" };
  try {
    if (NOTE_ONLY.has(activity)) return await recordDeliverability(activity, who.email, a, extra);
    // Write the private dashboard link into a FUB custom field (if configured +
    // we have the token), so agents can jump straight to the lead's dashboard.
    const dashField = process.env.FUB_DASHBOARD_FIELD;
    const customFields =
      dashField && who.token ? { [dashField]: dashboardUrl(who.token) } : undefined;
    return await sendFubLead({
      firstName: who.firstName,
      lastName: who.lastName,
      email: who.email,
      phone: who.phone,
      address: who.address,
      city: who.city,
      state: who.state,
      zip: who.zip,
      type: a.type,
      source: a.source,
      tags: a.tags,
      message: [a.label, extra].filter(Boolean).join("\n"),
      customFields,
    });
  } catch (e) {
    return { sent: false, reason: String(e) };
  }
}

type FubOk = { ok: true; id?: number };
type FubFail = { ok: false; reason: string };

/**
 * Tag + note on the person who already has this email. Never creates a person
 * and never posts an event. A failed call is returned, not thrown.
 */
async function recordDeliverability(
  activity: HomeownerActivity,
  email: string,
  spec: { tags: string[]; label: string },
  extra?: string,
): Promise<{ sent: boolean; reason?: string }> {
  const key = process.env.FUB_API_KEY;
  if (!key) return { sent: false, reason: "not_configured" };

  const found = await findPersonByEmail(key, email.trim());
  if (!found.ok || found.id == null) {
    const reason = found.ok ? "person_not_found" : found.reason;
    if (reason === "person_not_found") {
      console.warn(`[fubActivity] ${activity}: no Follow Up Boss person for ${email.trim()}; not creating one`);
    } else {
      console.warn(`[fubActivity] ${activity}: lookup failed (${reason}); skipped`);
    }
    return { sent: false, reason };
  }

  const text = [spec.label, extra].filter(Boolean).join("\n");
  const tag = await writeTags(key, found.id, spec.tags);
  // The key is already rate-limited. Another call would make it worse.
  if (!tag.ok && tag.reason === "fub_429") {
    console.warn(`[fubActivity] ${activity}: tag write rate-limited; note skipped`);
    return { sent: false, reason: "fub_429" };
  }
  const note = await writeNote(key, found.id, text);
  if (tag.ok && note.ok) return { sent: true };

  const reason = [tag.ok ? "" : `tag_${tag.reason}`, note.ok ? "" : `note_${note.reason}`].filter(Boolean).join(",");
  console.warn(`[fubActivity] ${activity}: ${reason}`);
  return { sent: false, reason };
}

/** GET /v1/people?email= — the same email match the Events API uses, without creating anyone. */
async function findPersonByEmail(key: string, email: string): Promise<FubOk | FubFail> {
  if (!email) return { ok: false, reason: "missing_email" };
  const params = new URLSearchParams({ email, limit: "1" });
  let res: Response;
  try {
    res = await fetch(`${FUB_BASE}/v1/people?${params}`, {
      headers: fubHeaders(key),
      signal: AbortSignal.timeout(FUB_TIMEOUT_MS),
    });
  } catch (e) {
    return { ok: false, reason: String(e) };
  }
  if (res.status === 429) {
    await drain(res);
    return { ok: false, reason: "fub_429" };
  }
  if (!res.ok) {
    await drain(res);
    return { ok: false, reason: `fub_${res.status}` };
  }
  try {
    const data = (await res.json()) as { people?: Array<{ id?: unknown }> };
    const person = Array.isArray(data?.people) ? data.people[0] : undefined;
    const id = positiveId(person?.id);
    if (!id) return { ok: false, reason: "person_not_found" };
    return { ok: true, id };
  } catch (e) {
    return { ok: false, reason: String(e) };
  }
}

/** PUT /v1/people/:id?mergeTags=true adds tags and leaves every existing tag in place. */
async function writeTags(key: string, personId: number, tags: string[]): Promise<FubOk | FubFail> {
  try {
    const res = await fetch(`${FUB_BASE}/v1/people/${encodeURIComponent(String(personId))}?mergeTags=true`, {
      method: "PUT",
      headers: fubHeaders(key, { "Content-Type": "application/json" }),
      body: JSON.stringify({ tags }),
      signal: AbortSignal.timeout(FUB_TIMEOUT_MS),
    });
    await drain(res);
    if (res.status === 429) return { ok: false, reason: "fub_429" };
    if (!res.ok) return { ok: false, reason: `fub_${res.status}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String(e) };
  }
}

/** POST /v1/notes. Notes do not trigger lead-alert texts; events do. */
async function writeNote(key: string, personId: number, body: string): Promise<FubOk | FubFail> {
  try {
    const res = await fetch(`${FUB_BASE}/v1/notes`, {
      method: "POST",
      headers: fubHeaders(key, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        personId,
        subject: body.split("\n")[0],
        body,
        isHtml: false,
      }),
      signal: AbortSignal.timeout(FUB_TIMEOUT_MS),
    });
    await drain(res);
    if (res.status === 429) return { ok: false, reason: "fub_429" };
    if (!res.ok) return { ok: false, reason: `fub_${res.status}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String(e) };
  }
}

function positiveId(value: unknown): number | undefined {
  if (typeof value === "boolean" || value == null) return undefined;
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : Number.NaN;
  if (!Number.isInteger(n) || n <= 0) return undefined;
  return n;
}

async function drain(res: Response): Promise<void> {
  try {
    await res.text();
  } catch {
    // The status is what the caller needs. A body that won't read is not a throw.
  }
}
