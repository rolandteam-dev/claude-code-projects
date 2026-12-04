/**
 * Welcome note a lead receives after their agent-page form lands in
 * Follow Up Boss. Pure rendering and send policy: no network, no secrets.
 *
 * The copy stays free of street addresses, emojis, and the words "broker"
 * and "brokered". The home-value address keeps the hyphen that is in its path.
 */

/** Ten minutes. One confirmation per lead address inside this window. */
export const CONFIRM_WINDOW_MS = 10 * 60 * 1000;

const sentAt = new Map<string, number>();

export const HOMES_URL = "https://www.therolandteam.com/homes";
export const HOME_VALUE_URL = "https://www.therolandteam.com/home-value";

const WELCOME = "Welcome to The Roland Team website, and thanks for signing up. I am glad you are here.";

const BROWSE = `You can browse every home for sale at ${HOMES_URL}. To save favorites, first create your free account on the site using this same email. Then when a home catches your eye, tap the heart to save it. I can see what you save, so I will know what you like and can keep an eye out for you.`;

const NEXT = `Whenever you are ready, you can schedule a tour right from any listing, or request a home evaluation at ${HOME_VALUE_URL} to see what your place is worth.`;

const QUESTIONS = "Questions anytime? Just reply to this email.";

export const AGENT_LEAD_CONFIRM_TEAM = "The Roland Team at LPT Realty";

/** Collapse whitespace so a name cannot break the subject or add extra lines. */
export function plainLine(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
}

export function agentLeadConfirmSubject(leadFirst: string): string {
  return `Welcome, ${plainLine(leadFirst)}`;
}

export function agentLeadConfirmText(leadFirst: string, agentName: string, agentEmail: string): string {
  return [
    `Hi ${plainLine(leadFirst)},`,
    "",
    WELCOME,
    "",
    BROWSE,
    "",
    NEXT,
    "",
    QUESTIONS,
    "",
    plainLine(agentName),
    AGENT_LEAD_CONFIRM_TEAM,
    agentEmail.trim().toLowerCase(),
  ].join("\n");
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function link(url: string): string {
  const safe = escapeHtml(url);
  return `<a href="${safe}">${safe}</a>`;
}

/** Same words as the plain text. The two site URLs and the agent email are links. */
export function agentLeadConfirmHtml(leadFirst: string, agentName: string, agentEmail: string): string {
  const email = agentEmail.trim().toLowerCase();
  const first = escapeHtml(plainLine(leadFirst));
  const name = escapeHtml(plainLine(agentName));
  return [
    `<div style="font-size:16px;line-height:1.5;color:#14161b;">`,
    `<p style="margin:0 0 16px;">Hi ${first},</p>`,
    `<p style="margin:0 0 16px;">${escapeHtml(WELCOME)}</p>`,
    `<p style="margin:0 0 16px;">You can browse every home for sale at ${link(HOMES_URL)}. To save favorites, first create your free account on the site using this same email. Then when a home catches your eye, tap the heart to save it. I can see what you save, so I will know what you like and can keep an eye out for you.</p>`,
    `<p style="margin:0 0 16px;">Whenever you are ready, you can schedule a tour right from any listing, or request a home evaluation at ${link(HOME_VALUE_URL)} to see what your place is worth.</p>`,
    `<p style="margin:0 0 16px;">${escapeHtml(QUESTIONS)}</p>`,
    `<p style="margin:0;">${name}<br>${escapeHtml(AGENT_LEAD_CONFIRM_TEAM)}<br><a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a></p>`,
    `</div>`,
  ].join("");
}

/** Mailbox inside "Name <a@b.com>", or the string itself when it is already an address. */
export function mailboxFromHeader(fromHeader: string): string {
  const trimmed = fromHeader.trim();
  const wrapped = trimmed.match(/<([^<>\s]+)>/);
  return (wrapped?.[1] ?? trimmed).trim().toLowerCase();
}

/**
 * From shows the agent's name. The address is the agent's own mailbox when it
 * sits on the same domain as the verified Resend sender (homeownerFrom()).
 * Otherwise it falls back to that verified team mailbox, and Reply-To stays
 * the agent's mailbox either way.
 */
export function agentLeadEnvelope(
  agent: { name: string; email: string },
  verifiedFrom: string,
): { from: string; replyTo: string } {
  const replyTo = agent.email.trim().toLowerCase();
  const verified = mailboxFromHeader(verifiedFrom);
  const verifiedDomain = verified.split("@")[1] ?? "";
  const agentDomain = replyTo.split("@")[1] ?? "";
  const address = verifiedDomain && agentDomain === verifiedDomain ? replyTo : verified || replyTo;
  return { from: `${plainLine(agent.name)} <${address}>`, replyTo };
}

/**
 * Send only after Follow Up Boss accepted the lead, the visitor left an
 * email, and the honeypot was empty. Callers still have to catch mail errors
 * so a failed send cannot fail the form.
 */
export function shouldSendAgentLeadConfirmation(input: {
  fubSent: boolean;
  email: string;
  honeypotFilled: boolean;
}): boolean {
  if (input.honeypotFilled) return false;
  if (!input.fubSent) return false;
  return input.email.trim().length > 0;
}

/**
 * True when this address may receive a confirmation now. Records the claim
 * so a second submit inside the window is skipped. In-memory, per server
 * instance: enough to blunt a double submit, not a global lock.
 */
export function claimConfirmationSlot(email: string, now = Date.now()): boolean {
  const key = email.trim().toLowerCase();
  if (!key) return false;
  const prev = sentAt.get(key);
  if (prev !== undefined && now - prev < CONFIRM_WINDOW_MS) return false;
  sentAt.set(key, now);
  if (sentAt.size > 5000) {
    for (const [addr, at] of sentAt) {
      if (now - at >= CONFIRM_WINDOW_MS) sentAt.delete(addr);
    }
  }
  return true;
}

export function clearConfirmationSlots(): void {
  sentAt.clear();
}
