/**
 * Hot-lead alert → an agent's inbox.
 *
 * Two sends share this module:
 *
 * 1. High-intent dashboard actions (valuation, cash offer, list, equity
 *    calculator) and the homeowner ingest. OFF unless either
 *    AGENT_ALERT_TO is set (every alert goes there — a test inbox) or
 *    AGENT_ALERTS_ENABLED === "true" (each lead's assigned agent, or the
 *    team email when nobody is assigned).
 *
 * 2. The hot-engagement email, sent by maybeCreateEngagementTask for the
 *    same FUB user who just received the task. This one stays off unless
 *    AGENT_ALERTS_ENABLED === "true". AGENT_ALERT_TO does not turn it on.
 *    When the flag is on, AGENT_ALERT_TO is CC'd; if the user's FUB email
 *    can't be resolved, AGENT_ALERT_TO is the To address instead.
 *
 * Requires RESEND_API_KEY to send. The engagement path also needs
 * FUB_API_KEY to read the user's email. Never throws.
 */
import { Resend } from "resend";
import { homeownerBrand, homeownerFrom } from "./brand";
import { FUB_BASE, fubHeaders } from "./fubMap";

const DEFAULT_HOT_TAGS = ["Requested CMA", "Cash Offer", "List With Us", "Equity Calculator", "Buyer Lead"];

function hotTags(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = (env.AGENT_ALERT_TAGS ?? "").trim();
  const list = raw ? raw.split(",").map((t) => t.trim()).filter(Boolean) : DEFAULT_HOT_TAGS;
  return list;
}

/** True when a lead's tags include one of the hot-signal tags. */
export function isHotSignal(tags: string[], env: NodeJS.ProcessEnv = process.env): boolean {
  const hot = new Set(hotTags(env).map((t) => t.toLowerCase()));
  return tags.some((t) => hot.has(t.toLowerCase()));
}

/** Exact "true". "TRUE", "1", and a test inbox alone do not enable the engagement email. */
export function agentAlertsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AGENT_ALERTS_ENABLED === "true";
}

export type AgentAlertLead = {
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
  address?: string;
  type?: string;
  tags: string[];
  message?: string;
  /** Property facts, when known (home-value funnel) — rendered as a details block. */
  beds?: number;
  baths?: number;
  sqft?: number;
  yearBuilt?: number;
  propertyType?: string;
  /** Sale timeline the lead selected, if any. */
  saleTimeline?: string;
  /** Instant AVM estimate shown to the lead — rendered as the headline number. */
  estimate?: { value?: number; low?: number; high?: number };
};

export type EngagementAlertInfo = { userId: number; personId: number; score: number };

export type EngagementAlertMessage = {
  to: string;
  cc: string[];
  replyTo: string;
  subject: string;
  html: string;
  text: string;
};

export type EngagementAlertDeps = {
  env?: NodeJS.ProcessEnv;
  lookupUser?: (userId: number, env: NodeJS.ProcessEnv) => Promise<{ email: string; name: string } | null>;
  send?: (message: EngagementAlertMessage, env: NodeJS.ProcessEnv) => Promise<{ ok: boolean; reason?: string }>;
};

/**
 * To = the task assignee's email. AGENT_ALERT_TO addresses are CC'd, except
 * a duplicate of To. With no assignee email, the first AGENT_ALERT_TO address
 * is To and the rest are CC. Null when there is nowhere to send.
 */
export function engagementAlertDelivery(
  assigneeEmail: string,
  alertTo: string | undefined,
): { to: string; cc: string[] } | null {
  const extras = (alertTo ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.includes("@"));
  const assignee = assigneeEmail.trim();
  if (assignee) {
    const cc = extras.filter((address) => address.toLowerCase() !== assignee.toLowerCase());
    return { to: assignee, cc };
  }
  if (!extras.length) return null;
  return { to: extras[0], cc: extras.slice(1) };
}

/** Follow Up Boss user email. Null when the key is missing or the call fails. */
export async function lookupFubUser(
  userId: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ email: string; name: string } | null> {
  const key = (env.FUB_API_KEY ?? "").trim();
  if (!key || !Number.isInteger(userId) || userId <= 0) return null;
  try {
    const res = await fetch(`${FUB_BASE}/v1/users/${userId}`, {
      headers: fubHeaders(key),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const user = (await res.json()) as { email?: unknown; name?: unknown };
    return {
      email: typeof user.email === "string" ? user.email.trim() : "",
      name: typeof user.name === "string" ? user.name.trim() : "",
    };
  } catch {
    return null;
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
/** Look up the lead in FUB and resolve their assigned agent's email + name + FUB person id. */
async function resolveAssignedAgent(
  leadEmail: string,
): Promise<{ email: string; name: string; personId: string } | null> {
  const key = process.env.FUB_API_KEY;
  if (!key || !leadEmail) return null;
  try {
    const p = new URLSearchParams({ email: leadEmail, limit: "1", fields: "id,name,assignedUserId,assignedTo" });
    const res = await fetch(`${FUB_BASE}/v1/people?${p.toString()}`, { headers: fubHeaders(key) });
    if (!res.ok) return null;
    const data: any = await res.json();
    const person = Array.isArray(data?.people) ? data.people[0] : null;
    if (!person) return null;
    const personId = String(person.id ?? "");
    const name = String(person.assignedTo ?? "");
    const uid = person.assignedUserId;
    if (!uid) return { email: "", name, personId };
    const ures = await fetch(`${FUB_BASE}/v1/users/${uid}`, { headers: fubHeaders(key) });
    if (!ures.ok) return { email: "", name, personId };
    const u: any = await ures.json();
    return { email: String(u?.email ?? ""), name: String(u?.name ?? name), personId };
  } catch {
    return null;
  }
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const esc = (s: string) => s.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c] as string);

function alertCopy(
  lead: AgentAlertLead,
  signal: string,
  assignedName: string,
  personId: string,
  subdomain: string,
): { subject: string; html: string; text: string } {
  const name = [lead.firstName, lead.lastName].filter(Boolean).join(" ").trim() || "A homeowner";
  const fubLink = personId && subdomain ? `https://${subdomain}.followupboss.com/2/people/view/${personId}` : "";

  const money = (n?: number) =>
    typeof n === "number" && Number.isFinite(n) && n > 0
      ? n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 })
      : "";
  const numFmt = (n?: number) =>
    typeof n === "number" && Number.isFinite(n) && n > 0 ? n.toLocaleString("en-US") : "";

  const row = (label: string, value?: string) =>
    value
      ? `<tr><td style="padding:3px 14px 3px 0;color:#8a8a8a;white-space:nowrap;vertical-align:top;">${label}</td><td style="padding:3px 0;color:#1c1c1c;font-weight:600;">${esc(value)}</td></tr>`
      : "";
  const sectionTitle = (t: string) =>
    `<div style="margin:22px 0 6px;font-size:13px;font-weight:700;letter-spacing:0.3px;color:#3F3D56;">${t}</div>`;
  const table = (rows: string) => (rows.trim() ? `<table style="font-size:14px;border-collapse:collapse;">${rows}</table>` : "");

  const bathsText = lead.baths ? `${numFmt(lead.baths)}` : "";
  const propertyRows =
    row("Address", lead.address) +
    row("Beds", numFmt(lead.beds)) +
    row("Baths", bathsText) +
    row("Square Feet", numFmt(lead.sqft)) +
    row("Year Built", lead.yearBuilt ? String(lead.yearBuilt) : "") +
    row("Property Type", lead.propertyType);
  const hasProperty = !!(lead.beds || lead.baths || lead.sqft || lead.yearBuilt || lead.propertyType);

  const est = lead.estimate;
  const avmValue = money(est?.value);
  const avmRange = money(est?.low) && money(est?.high) ? `${money(est?.low)} – ${money(est?.high)}` : "";
  const avmBlock = avmValue
    ? `<div style="margin:18px 0 0;padding:14px 16px;border:1px solid #E7E2D3;border-radius:10px;background:#FBF9F3;">
         <div style="font-size:12px;text-transform:uppercase;letter-spacing:1px;color:#8a6d2b;font-weight:700;">Estimated Value</div>
         <div style="font-size:26px;font-weight:700;color:#1c1c1c;margin-top:2px;">${avmValue}</div>
         ${avmRange ? `<div style="font-size:13px;color:#5a5a5a;margin-top:2px;">Likely range ${avmRange}</div>` : ""}
       </div>`
    : "";

  const html = `
  <div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1c1c1c;">
    <div style="height:4px;background:#8a6d2b;border-radius:2px;"></div>
    <div style="margin-top:16px;font-size:13px;text-transform:uppercase;letter-spacing:1px;color:#8a6d2b;font-weight:700;">The Roland Team · Homeowner Dashboard</div>
    <h2 style="margin:6px 0 2px;font-size:22px;">${esc(signal)}</h2>
    <p style="margin:0 0 4px;font-size:14px;color:#5a5a5a;">The lead details are below — reply to this email to reach ${esc(name)} directly.</p>

    ${sectionTitle("Contact Details")}
    ${table(row("Name", name) + row("Email", lead.email) + row("Phone", lead.phone) + (assignedName ? row("Assigned to", assignedName) : ""))}

    ${hasProperty ? sectionTitle("Property Details") + table(propertyRows) : ""}
    ${avmBlock}
    ${lead.saleTimeline ? sectionTitle("Lead Preferences") + table(row("Sale Timeline", lead.saleTimeline)) : ""}

    ${lead.message ? `<p style="margin:18px 0 0;font-size:14px;color:#3a3a3a;white-space:pre-line;">${esc(lead.message)}</p>` : ""}
    ${fubLink ? `<p style="margin:20px 0 0;"><a href="${fubLink}" style="display:inline-block;background:#8a6d2b;color:#fff;text-decoration:none;padding:11px 22px;border-radius:8px;font-weight:600;font-size:14px;">Open in Follow Up Boss</a></p>` : ""}
    <p style="margin:22px 0 0;font-size:12px;color:#9a9a9a;">Sent by The Roland Team homeowner dashboard. Reply to reach the lead directly.</p>
  </div>`;

  const text = [
    signal,
    "",
    `Name: ${name}`,
    lead.email ? `Email: ${lead.email}` : "",
    lead.phone ? `Phone: ${lead.phone}` : "",
    assignedName ? `Assigned to: ${assignedName}` : "",
    lead.address ? `Address: ${lead.address}` : "",
    avmValue ? `Estimated value: ${avmValue}${avmRange ? ` (likely range ${avmRange})` : ""}` : "",
    lead.saleTimeline ? `Sale timeline: ${lead.saleTimeline}` : "",
    lead.message ? `\n${lead.message}` : "",
    fubLink ? `\nOpen in Follow Up Boss: ${fubLink}` : "",
    "\nReply to this email to reach the lead directly.",
  ]
    .filter((line) => line !== "")
    .join("\n");

  const subject = `🔥 ${signal} — ${name}${lead.address ? ` · ${lead.address}` : ""}`;
  return { subject, html, text };
}

async function deliverAlert(
  to: string,
  copy: { subject: string; html: string; text: string },
  replyTo: string,
  resendKey: string,
  cc?: string[],
): Promise<{ sent: boolean; reason?: string }> {
  try {
    const resend = new Resend(resendKey);
    const { error } = await resend.emails.send({
      from: homeownerFrom(),
      to,
      replyTo,
      subject: copy.subject,
      html: copy.html,
      text: copy.text,
      ...(cc && cc.length ? { cc } : {}),
    });
    if (error) return { sent: false, reason: String(error) };
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: String(e) };
  }
}

/**
 * Email the assigned agent about a hot lead. Never throws. Returns
 * {sent:false, reason} when disabled/unconfigured so the caller degrades safely.
 */
export async function notifyAssignedAgent(
  lead: AgentAlertLead,
  opts?: { force?: boolean; signal?: string },
): Promise<{ sent: boolean; reason?: string }> {
  if (!opts?.force && !isHotSignal(lead.tags)) return { sent: false, reason: "not_hot" };

  const override = (process.env.AGENT_ALERT_TO ?? "").trim();
  const enabled = agentAlertsEnabled();
  if (!override && !enabled) return { sent: false, reason: "disabled" };

  const resendKey = process.env.RESEND_API_KEY;
  if (!resendKey) return { sent: false, reason: "resend_not_configured" };

  const resolved = lead.email ? await resolveAssignedAgent(lead.email) : null;
  const to = override || resolved?.email || homeownerBrand.email;
  if (!to) return { sent: false, reason: "no_recipient" };

  const signal =
    opts?.signal ??
    lead.tags.find((t) => hotTags().map((x) => x.toLowerCase()).includes(t.toLowerCase())) ??
    lead.type ??
    "Dashboard action";
  const subdomain = (process.env.FUB_ACCOUNT_SUBDOMAIN ?? "therolandteam1").trim();
  const copy = alertCopy(lead, signal, resolved?.name ?? "", resolved?.personId ?? "", subdomain);
  return deliverAlert(to, copy, lead.email || homeownerBrand.email, resendKey);
}

/**
 * Email the FUB user who received the hot-engagement task. Never throws.
 * Off unless AGENT_ALERTS_ENABLED is exactly "true".
 */
export async function notifyEngagementAssignee(
  homeowner: {
    firstName?: string;
    lastName?: string;
    email?: string;
    phone?: string;
    address?: string;
    city?: string;
    state?: string;
    zip?: string;
  },
  info: EngagementAlertInfo,
  deps?: EngagementAlertDeps,
): Promise<{ sent: boolean; reason?: string }> {
  const env = deps?.env ?? process.env;
  if (!agentAlertsEnabled(env)) return { sent: false, reason: "disabled" };

  const send = deps?.send;
  const resendKey = (env.RESEND_API_KEY ?? "").trim();
  if (!send && !resendKey) return { sent: false, reason: "resend_not_configured" };

  let user = { email: "", name: "" };
  try {
    const found = await (deps?.lookupUser ?? lookupFubUser)(info.userId, env);
    if (found) user = found;
  } catch {
    user = { email: "", name: "" };
  }

  const delivery = engagementAlertDelivery(user.email, env.AGENT_ALERT_TO);
  if (!delivery) return { sent: false, reason: "no_recipient" };

  const address = `${homeowner.address ?? ""}, ${homeowner.city ?? ""}, ${homeowner.state ?? ""} ${homeowner.zip ?? ""}`.trim();
  const lead: AgentAlertLead = {
    firstName: homeowner.firstName,
    lastName: homeowner.lastName,
    email: homeowner.email,
    phone: homeowner.phone,
    address,
    type: "Seller Inquiry",
    tags: ["Hot Homeowner"],
    message: `Reached a hot engagement score (${info.score}). Worth a proactive call.`,
  };
  const signal = `Hot homeowner — score ${info.score}`;
  const subdomain = (env.FUB_ACCOUNT_SUBDOMAIN ?? "therolandteam1").trim();
  const copy = alertCopy(lead, signal, user.name, String(info.personId), subdomain);
  const replyTo = homeowner.email || homeownerBrand.email;

  if (send) {
    try {
      const result = await send(
        { to: delivery.to, cc: delivery.cc, replyTo, subject: copy.subject, html: copy.html, text: copy.text },
        env,
      );
      return result.ok ? { sent: true } : { sent: false, reason: result.reason ?? "send_failed" };
    } catch (e) {
      return { sent: false, reason: String(e) };
    }
  }
  return deliverAlert(delivery.to, copy, replyTo, resendKey, delivery.cc);
}
