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
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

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
