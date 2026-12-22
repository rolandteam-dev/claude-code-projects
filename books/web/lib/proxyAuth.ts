import { bearerToken, financeTokenConfigured, tokensMatch } from "./ingestAuth";

export type ReviewBearerResult =
  | { ok: true }
  | { ok: false; status: 401 | 403; error: string };

/** True when the caller is attempting token auth rather than a browser session. */
export function authorizationPresented(header: string | null): boolean {
  return Boolean(header && header.trim());
}

/**
 * Same BOOKS_API_TOKEN check as the ingest routes: Bearer scheme, configured
 * token, and a timing-safe compare. Missing or invalid tokens never succeed.
 */
export function reviewBearerAuthorized(authorization: string | null): ReviewBearerResult {
  const expected = financeTokenConfigured();
  if (!expected) {
    return { ok: false, status: 403, error: "BOOKS_API_TOKEN is not configured" };
  }
  const presented = bearerToken(authorization);
  if (!presented) {
    return { ok: false, status: 401, error: "unauthorized" };
  }
  if (!tokensMatch(presented, expected)) {
    return { ok: false, status: 401, error: "unauthorized" };
  }
  return { ok: true };
}

export function isReviewProxyPath(path: string): boolean {
  return path === "/api/proxy" || path.startsWith("/api/proxy/");
}
