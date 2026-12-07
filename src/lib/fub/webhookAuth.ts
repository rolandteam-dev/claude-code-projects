/**
 * Follow Up Boss webhook authentication.
 *
 * Two layers:
 *  1. A shared secret in the registered URL (?secret=) or an Authorization: Bearer
 *     header — simple, but the secret rides in the URL, so it can leak into access
 *     logs. This is the legacy gate and stays the fallback.
 *  2. An HMAC signature of the request body. FUB signs every delivery with the
 *     registered system's X-System-Key and sends the digest in the `FUB-Signature`
 *     header. The key never rides in the URL, and the signature proves FUB produced
 *     THIS exact body — so it's the stronger check.
 *
 * FUB's exact signature construction is not in any doc we can reach from CI, and
 * third-party implementations disagree on whether the HMAC is taken over the raw
 * body or its base64 encoding. So `checkFubSignature` accepts EITHER and reports
 * which matched — letting the team confirm the real construction from one captured
 * delivery (observe mode) before enforcing it (strict mode). Accepting both does
 * not weaken anything: both are keyed by the secret system key, so neither can be
 * forged without it.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** HMAC-SHA256(message) under `key`, lowercase hex. */
export function hmacHex(key: string, message: string): string {
  return createHmac("sha256", key).update(message, "utf8").digest("hex");
}

/** Constant-time compare of two hex strings (false on any length/parse mismatch). */
export function safeEqualHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

export type SignatureCheck = {
  /** a FUB-Signature header was present */
  present: boolean;
  /** it matched our HMAC for one of the accepted constructions */
  valid: boolean;
  /** which message construction matched (diagnostic; confirms FUB's real format) */
  construction?: "base64" | "raw";
};

/**
 * Verify the `FUB-Signature` header: HMAC-SHA256 (hex) of the body keyed by the
 * X-System-Key. Tries both the base64(body) and raw-body constructions.
 */
export function checkFubSignature(
  rawBody: string,
  header: string | null | undefined,
  key: string | undefined | null,
): SignatureCheck {
  const sig = (header ?? "").trim().toLowerCase().replace(/^sha256=/, "");
  if (!sig) return { present: false, valid: false };
  if (!key) return { present: true, valid: false }; // can't verify without the key
  const base64 = Buffer.from(rawBody, "utf8").toString("base64");
  if (safeEqualHex(sig, hmacHex(key, base64))) return { present: true, valid: true, construction: "base64" };
  if (safeEqualHex(sig, hmacHex(key, rawBody))) return { present: true, valid: true, construction: "raw" };
  return { present: true, valid: false };
}

export type FubAuthDecision = {
  ok: boolean;
  /** what authorized the request (null when rejected) */
  via: "signature" | "shared-secret" | null;
  signature: SignatureCheck;
  reason?: string;
};

/**
 * Decide whether a FUB webhook POST is authorized.
 *
 *  - strict (FUB_WEBHOOK_REQUIRE_SIGNATURE=true): a VALID FUB-Signature is required.
 *    Missing or invalid → rejected (fail closed). The shared secret is not enough.
 *  - default (back-compat / safe rollout): the shared secret authorizes as before,
 *    and a valid signature also authorizes on its own. A present-but-INVALID
 *    signature does NOT block in this mode (so a not-yet-confirmed signing format
 *    can never break live deliveries) — it's only surfaced for observation.
 *
 * Either way the endpoint is never anonymous: with neither a matching secret nor a
 * valid signature, it rejects.
 */
export function decideFubAuth(input: {
  requireSignature: boolean;
  sharedSecretOk: boolean;
  signature: SignatureCheck;
}): FubAuthDecision {
  const { requireSignature, sharedSecretOk, signature } = input;
  if (requireSignature) {
    if (signature.valid) return { ok: true, via: "signature", signature };
    return { ok: false, via: null, signature, reason: signature.present ? "invalid signature" : "signature required" };
  }
  if (sharedSecretOk) return { ok: true, via: signature.valid ? "signature" : "shared-secret", signature };
  if (signature.valid) return { ok: true, via: "signature", signature };
  return { ok: false, via: null, signature, reason: "unauthorized" };
}
