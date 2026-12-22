/**
 * Sealed identity for a buyer-campaign link.
 *
 * The address is encrypted (AES-256-GCM), not put in the query string. A
 * tampered token fails to open. The expiry is inside the authenticated
 * payload, so it cannot be extended without the secret.
 *
 * BUYER_LINK_SECRET is required. There is no fallback to CRON_SECRET: sharing
 * that secret with cron jobs would let anyone who can read the cron secret
 * mint or open every buyer link. Missing, blank, or shorter than 16
 * characters, sealing and opening both fail closed (they return null).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";

const IV_BYTES = 12;
const TAG_BYTES = 16;
const MIN_SECRET_LENGTH = 16;
/** Ninety days. A wake-up link should survive a slow reply, not forever. */
export const DEFAULT_BUYER_LINK_TTL_SECONDS = 90 * 24 * 60 * 60;
const MAX_TOKEN_LENGTH = 512;
/** Action tokens carry a destination hint, so they may be longer than an identity-only token. */
const MAX_ACTION_TOKEN_LENGTH = 2048;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export const BUYER_LINK_ACTIONS = ["listing", "search", "seller", "pause", "unsubscribe"] as const;
export type BuyerLinkAction = (typeof BUYER_LINK_ACTIONS)[number];

export type BuyerActionClaims = {
  action: BuyerLinkAction;
  listingId?: string;
  city?: string;
  price?: number;
  cities?: string[];
  minPrice?: number;
  maxPrice?: number;
};

export type OpenedBuyerAction = OpenedBuyerLink & BuyerActionClaims;

export type SealOptions = {
  /** When the link is minted. Tests pin this. Defaults to now. */
  now?: Date;
  /** Lifetime in seconds. Defaults to {@link DEFAULT_BUYER_LINK_TTL_SECONDS}. */
  ttlSeconds?: number;
};

export type OpenedBuyerLink = {
  email: string;
  /** Unix seconds when the token stops opening. */
  exp: number;
};

function buyerLinkSecret(): string | null {
  // Do not read CRON_SECRET, HOMEOWNER_TOKEN_SALT, or any other env var.
  const secret = (process.env.BUYER_LINK_SECRET ?? "").trim();
  if (secret.length < MIN_SECRET_LENGTH) return null;
  return secret;
}

function key(): Buffer | null {
  const secret = buyerLinkSecret();
  if (!secret) return null;
  return createHash("sha256").update(secret).digest();
}

/** True only when BUYER_LINK_SECRET is set and long enough to seal a link. */
export function buyerLinkConfigured(): boolean {
  return buyerLinkSecret() !== null;
}

/**
 * Throws when a caller must mint a link and no usable secret is configured.
 * The message names the variable and never includes the secret.
 */
export function requireBuyerLinkSecret(): string {
  const secret = buyerLinkSecret();
  if (!secret) {
    throw new Error("BUYER_LINK_SECRET is not set (need at least 16 characters; no fallback secret)");
  }
  return secret;
}

/**
 * Seal an email into a URL-safe token. Returns null when the secret is
 * missing, the address is not an email, or the lifetime is not a positive
 * finite number of seconds.
 */
export function sealBuyerLink(email: string, opts: SealOptions = {}): string | null {
  const k = key();
  const value = email.trim().toLowerCase();
  if (!k || !EMAIL.test(value)) return null;
  const ttl = opts.ttlSeconds ?? DEFAULT_BUYER_LINK_TTL_SECONDS;
  if (!Number.isFinite(ttl) || ttl <= 0) return null;
  const nowSec = Math.floor((opts.now ?? new Date()).getTime() / 1000);
  const payload = JSON.stringify({ v: 1, e: value, exp: nowSec + Math.floor(ttl) });
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", k, iv);
  const enc = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
  return Buffer.concat([iv, enc, cipher.getAuthTag()]).toString("base64url");
}

/**
 * Open a sealed token. Returns null for a missing secret, a bad token, a
 * tampered token, a token sealed with a different secret, or an expired token.
 */
export function openBuyerLink(token: string | null | undefined, opts: { now?: Date } = {}): OpenedBuyerLink | null {
  const k = key();
  if (!k || !token || token.length > MAX_TOKEN_LENGTH) return null;
  try {
    const raw = Buffer.from(token, "base64url");
    if (raw.length <= IV_BYTES + TAG_BYTES) return null;
    const iv = raw.subarray(0, IV_BYTES);
    const tag = raw.subarray(raw.length - TAG_BYTES);
    const body = raw.subarray(IV_BYTES, raw.length - TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", k, iv);
    decipher.setAuthTag(tag);
    const text = Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(text) as { v?: unknown; e?: unknown; exp?: unknown };
    if (parsed.v !== 1 || typeof parsed.e !== "string" || typeof parsed.exp !== "number") return null;
    if (!EMAIL.test(parsed.e) || !Number.isFinite(parsed.exp)) return null;
    const nowSec = Math.floor((opts.now ?? new Date()).getTime() / 1000);
    if (nowSec >= parsed.exp) return null;
    return { email: parsed.e, exp: parsed.exp };
  } catch {
    return null;
  }
}

function isAction(value: unknown): value is BuyerLinkAction {
  return typeof value === "string" && (BUYER_LINK_ACTIONS as readonly string[]).includes(value);
}

function cleanId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || text.length > 80) return undefined;
  return text;
}

function cleanCities(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const cities = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item && item.length <= 40)
    .slice(0, 6);
  return cities.length ? cities : undefined;
}

function cleanMoney(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100_000_000) return undefined;
  return Math.round(value);
}

/**
 * Seal an email plus a click action. Same secret, expiry, and fail-closed
 * rules as {@link sealBuyerLink}. The destination itself is not stored in the
 * token: the click route rebuilds it from the action so a tampered link
 * cannot become an open redirect.
 */
export function sealBuyerAction(email: string, claims: BuyerActionClaims, opts: SealOptions = {}): string | null {
  const k = key();
  const value = email.trim().toLowerCase();
  if (!k || !EMAIL.test(value) || !isAction(claims.action)) return null;
  const ttl = opts.ttlSeconds ?? DEFAULT_BUYER_LINK_TTL_SECONDS;
  if (!Number.isFinite(ttl) || ttl <= 0) return null;
  const nowSec = Math.floor((opts.now ?? new Date()).getTime() / 1000);
  const payload = JSON.stringify({
    v: 2,
    e: value,
    exp: nowSec + Math.floor(ttl),
    a: claims.action,
    l: cleanId(claims.listingId),
    c: cleanId(claims.city),
    p: cleanMoney(claims.price),
    cities: cleanCities(claims.cities),
    min: cleanMoney(claims.minPrice),
    max: cleanMoney(claims.maxPrice),
  });
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", k, iv);
  const enc = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
  return Buffer.concat([iv, enc, cipher.getAuthTag()]).toString("base64url");
}

/** Open a v2 action token. Identity-only v1 tokens do not open here. */
export function openBuyerAction(token: string | null | undefined, opts: { now?: Date } = {}): OpenedBuyerAction | null {
  const k = key();
  if (!k || !token || token.length > MAX_ACTION_TOKEN_LENGTH) return null;
  try {
    const raw = Buffer.from(token, "base64url");
    if (raw.length <= IV_BYTES + TAG_BYTES) return null;
    const iv = raw.subarray(0, IV_BYTES);
    const tag = raw.subarray(raw.length - TAG_BYTES);
    const body = raw.subarray(IV_BYTES, raw.length - TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", k, iv);
    decipher.setAuthTag(tag);
    const text = Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(text) as {
      v?: unknown;
      e?: unknown;
      exp?: unknown;
      a?: unknown;
      l?: unknown;
      c?: unknown;
      p?: unknown;
      cities?: unknown;
      min?: unknown;
      max?: unknown;
    };
    if (parsed.v !== 2 || typeof parsed.e !== "string" || typeof parsed.exp !== "number" || !isAction(parsed.a)) {
      return null;
    }
    if (!EMAIL.test(parsed.e) || !Number.isFinite(parsed.exp)) return null;
    const nowSec = Math.floor((opts.now ?? new Date()).getTime() / 1000);
    if (nowSec >= parsed.exp) return null;
    return {
      email: parsed.e,
      exp: parsed.exp,
      action: parsed.a,
      listingId: cleanId(parsed.l),
      city: cleanId(parsed.c),
      price: cleanMoney(parsed.p),
      cities: cleanCities(parsed.cities),
      minPrice: cleanMoney(parsed.min),
      maxPrice: cleanMoney(parsed.max),
    };
  } catch {
    return null;
  }
}
