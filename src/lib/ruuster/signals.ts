/**
 * Decide whether a Resend bounce or complaint belongs to HomeAlerts.
 *
 * The shared webhook sees every message on the Resend account. HomeAlerts
 * stamps `email_kind=home-alerts` at send time and sends from
 * mail.therolandteam.com. A tagged message is HomeAlerts only when that tag
 * matches. Untagged mail counts only when the From domain is the HomeAlerts
 * sending domain, so a later move of other programs onto that domain cannot
 * override an explicit tag.
 */
import { EMAIL_KIND_TAG } from "@/lib/email/clickKind";
import { ruusterFromAddress } from "./brand";

export const HOME_ALERTS_EMAIL_KIND = "home-alerts";

export type ResendSignalData = {
  from?: unknown;
  tags?: unknown;
};

function emailKindTag(tags: unknown): string | undefined {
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

function mailbox(from: string): string {
  const angled = from.match(/<([^>]+)>/);
  return (angled ? angled[1] : from).trim().toLowerCase();
}

function domainOf(from: unknown): string {
  if (typeof from !== "string") return "";
  const email = mailbox(from);
  const at = email.lastIndexOf("@");
  return at >= 0 ? email.slice(at + 1) : "";
}

export function homeAlertsSendingDomain(env: NodeJS.ProcessEnv = process.env): string {
  const from = ruusterFromAddress(env).trim().toLowerCase();
  const at = from.lastIndexOf("@");
  return at >= 0 ? from.slice(at + 1) : "mail.therolandteam.com";
}

/** True when this Resend event is from a HomeAlerts listing email. */
export function isHomeAlertsResendEvent(
  data: ResendSignalData | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const kind = emailKindTag(data?.tags);
  if (kind) return kind === HOME_ALERTS_EMAIL_KIND;
  const domain = domainOf(data?.from);
  return Boolean(domain) && domain === homeAlertsSendingDomain(env);
}
