/**
 * Email-scanner and prefetch filtering.
 *
 * Corporate security tools open every link in a message. Those hits must not
 * count as a listing click or fire a hot-lead alert. Unsubscribe and pause
 * still honor a GET, because an opt-out should stick even if a scanner opened it.
 */

const SCANNER_UA =
  /(bot|crawler|spider|preview|scan|slurp|facebookexternalhit|slackbot|twitterbot|linkedinbot|proofpoint|mimecast|barracuda|safelinks|urlscan|python-requests|curl\/|wget|go-http-client|java\/|okhttp|phantom|headless)/i;

export function isScannerUserAgent(userAgent: string | null | undefined): boolean {
  const ua = (userAgent ?? "").trim();
  if (!ua) return true;
  return SCANNER_UA.test(ua);
}

export function isPrefetchRequest(headers: { get(name: string): string | null }): boolean {
  const purpose = `${headers.get("purpose") ?? ""} ${headers.get("sec-purpose") ?? ""} ${headers.get("x-purpose") ?? ""} ${headers.get("x-moz") ?? ""}`.toLowerCase();
  return purpose.includes("prefetch") || purpose.includes("preview") || headers.get("x-moz") === "prefetch";
}

export function isInstantPrefetch(sentAt: Date | null | undefined, now: Date, windowSeconds = 20): boolean {
  if (!sentAt) return false;
  const delta = now.getTime() - sentAt.getTime();
  return delta >= 0 && delta < windowSeconds * 1000;
}

export function shouldIgnoreEngagementClick(args: {
  userAgent?: string | null;
  headers: { get(name: string): string | null };
  lastSentAt?: Date | null;
  now: Date;
  confirmed?: boolean;
}): boolean {
  if (args.confirmed) return false;
  if (isScannerUserAgent(args.userAgent)) return true;
  if (isPrefetchRequest(args.headers)) return true;
  if (isInstantPrefetch(args.lastSentAt ?? null, args.now)) return true;
  return false;
}
