import { NextResponse } from "next/server";
import { isRepliersBlocked, isRepliersHttpError, isRepliersThrottle } from "./repliersErrors";

/** Map a Repliers 429/403 onto our own route. Other errors return null. */
export function repliersFirewallResponse(err: unknown): NextResponse | null {
  if (!isRepliersHttpError(err)) return null;
  if (isRepliersThrottle(err)) {
    const headers = new Headers();
    if (err.retryAfter) headers.set("Retry-After", err.retryAfter);
    return NextResponse.json(
      { ok: false, error: "rate_limited", retryAfter: err.retryAfter },
      { status: 429, headers },
    );
  }
  if (isRepliersBlocked(err)) {
    return NextResponse.json({ ok: false, error: "blocked" }, { status: 403 });
  }
  return null;
}

export function retryAfterHeader(value: string | null | undefined): HeadersInit | undefined {
  return value ? { "Retry-After": value } : undefined;
}
