/**
 * Signed, time-limited links for the internal admin pages that the daily
 * Segment Watch email points at.
 *
 * The email used to link straight to /admin/<page>, which asks for the shared
 * ADMIN_TOKEN (?key=). Recipients do not have that key, so the links were dead
 * ends. Each email link now carries ?link=<exp>.<sig>: an expiry (unix
 * seconds) plus an HMAC-SHA256 over the page scope and that expiry.
 *
 *  - Keyed from ADMIN_TOKEN with a fixed label, so no new env var is needed and
 *    the link can never reveal or be turned back into ADMIN_TOKEN.
 *  - Scoped to one page: a link for /admin/listings does not open
 *    /admin/closings.
 *  - Read-only: pages do not hand the admin key to write actions (such as
 *    "Tag expired") when access came from a link.
 *  - Rotating ADMIN_TOKEN invalidates every outstanding link.
 *
 * The ?key=ADMIN_TOKEN path keeps working unchanged.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const ADMIN_LINK_PAGES = [
  "/admin/referral-watch",
  "/admin/high-intent",
  "/admin/expireds",
  "/admin/closings",
  "/admin/listings",
] as const;

export type AdminLinkPage = (typeof ADMIN_LINK_PAGES)[number];

/** How long a link from the daily email stays valid. */
export const ADMIN_LINK_TTL_DAYS = 14;
const TTL_SECONDS = ADMIN_LINK_TTL_DAYS * 24 * 60 * 60;
/** Allowance for clock skew before treating a far-future expiry as invalid. */
const MAX_FUTURE_SECONDS = TTL_SECONDS + 24 * 60 * 60;

const LABEL = "roland-admin-email-link-v1";

function adminSecret(env: NodeJS.ProcessEnv): string {
  return (env.ADMIN_TOKEN || "").trim();
}

function sign(page: string, exp: number, secret: string): string {
  const derived = createHmac("sha256", secret).update(LABEL).digest();
  return createHmac("sha256", derived).update(page + "|" + exp).digest("base64url");
}

/** "<exp>.<sig>" for one page, or "" when ADMIN_TOKEN is not set. */
export function signAdminLink(
  page: AdminLinkPage,
  opts: { now?: number; ttlSeconds?: number; env?: NodeJS.ProcessEnv } = {},
): string {
  const secret = adminSecret(opts.env ?? process.env);
  if (!secret) return "";
  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  const exp = now + (opts.ttlSeconds ?? TTL_SECONDS);
  return exp + "." + sign(page, exp, secret);
}

/**
 * Absolute URL to a page with a signed link attached.
 * Falls back to the bare URL when ADMIN_TOKEN is unset (same as before).
 */
export function adminEmailUrl(
  base: string,
  page: AdminLinkPage,
  opts: { now?: number; extra?: Record<string, string>; env?: NodeJS.ProcessEnv } = {},
): string {
  const root = base.replace(/\/$/, "");
  const params = new URLSearchParams(opts.extra ?? {});
  const link = signAdminLink(page, { now: opts.now, env: opts.env });
  if (link) params.set("link", link);
  const qs = params.toString();
  return root + page + (qs ? "?" + qs : "");
}

export type AdminLinkCheck =
  | { ok: true; exp: number }
  | { ok: false; reason: "missing" | "malformed" | "expired" | "bad_signature" | "not_configured" };

export function verifyAdminLink(
  page: AdminLinkPage,
  link: string | undefined | null,
  opts: { now?: number; env?: NodeJS.ProcessEnv } = {},
): AdminLinkCheck {
  if (!link) return { ok: false, reason: "missing" };
  const secret = adminSecret(opts.env ?? process.env);
  if (!secret) return { ok: false, reason: "not_configured" };
  const m = /^(\d{9,11})\.([A-Za-z0-9_-]{43})$/.exec(link);
  if (!m) return { ok: false, reason: "malformed" };
  const exp = Number(m[1]);
  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  const want = Buffer.from(sign(page, exp, secret));
  const got = Buffer.from(m[2]);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, reason: "bad_signature" };
  if (exp <= now) return { ok: false, reason: "expired" };
  if (exp - now > MAX_FUTURE_SECONDS) return { ok: false, reason: "expired" };
  return { ok: true, exp };
}

export type AdminAccess =
  | { ok: true; via: "key"; key: string; link: "" }
  | { ok: true; via: "link"; key: ""; link: string }
  | { ok: false; via: null; key: ""; link: "" };

/**
 * Gate for an admin page: the shared key (?key=ADMIN_TOKEN) or a valid signed
 * link for this page (?link=).
 */
export function checkAdminAccess(
  page: AdminLinkPage,
  params: { key?: string; link?: string },
  opts: { now?: number; env?: NodeJS.ProcessEnv } = {},
): AdminAccess {
  const expected = (opts.env ?? process.env).ADMIN_TOKEN;
  if (expected && params.key === expected) return { ok: true, via: "key", key: params.key, link: "" };
  if (expected && params.link && verifyAdminLink(page, params.link, opts).ok) {
    return { ok: true, via: "link", key: "", link: params.link };
  }
  return { ok: false, via: null, key: "", link: "" };
}

/**
 * Query string for in-page navigation (day filters), carrying whichever
 * credential opened the page, so the key is never added to a link-only visit.
 */
export function adminNavQuery(access: AdminAccess, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams();
  if (access.ok && access.via === "key") params.set("key", access.key);
  if (access.ok && access.via === "link") params.set("link", access.link);
  for (const [k, v] of Object.entries(extra)) params.set(k, v);
  const qs = params.toString();
  return qs ? "?" + qs : "";
}
