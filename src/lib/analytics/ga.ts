/**
 * GA4 measurement id for home.therolandteam.com.
 * Unset or invalid, analytics stay off. The value is public by design.
 *
 * Call this on the server and pass the result to the client. Next.js inlines
 * only a direct `process.env.NEXT_PUBLIC_*` reference; reading the name
 * through an env object stays empty in the browser bundle.
 */
export function gaMeasurementId(env: NodeJS.ProcessEnv = process.env): string | null {
  const id = (env.NEXT_PUBLIC_GA_MEASUREMENT_ID ?? "").trim();
  return /^G-[A-Z0-9]+$/.test(id) ? id : null;
}

export const GA_LINKER_DOMAINS = [
  "therolandteam.com",
  "www.therolandteam.com",
  "home.therolandteam.com",
] as const;

export function trackGaEvent(name: string, params?: Record<string, string | number | boolean>): void {
  if (typeof window === "undefined") return;
  const gtag = (window as unknown as { gtag?: (...args: unknown[]) => void }).gtag;
  if (typeof gtag !== "function") return;
  gtag("event", name, params ?? {});
}
