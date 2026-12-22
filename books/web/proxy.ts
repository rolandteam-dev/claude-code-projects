import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import {
  authorizationPresented,
  isReviewProxyPath,
  reviewBearerAuthorized,
} from "./lib/proxyAuth";
import { devOpen, readSession } from "./lib/session";

export function proxy(request: NextRequest) {
  const path = request.nextUrl.pathname;
  if (
    path.startsWith("/api/auth") ||
    path === "/api/ingest/finance" ||
    path === "/api/ingest/sn-detail" ||
    path === "/api/ingest/closings" ||
    path === "/api/ingest/gusto" ||
    path === "/api/categorize/rerun" ||
    path.startsWith("/_next") ||
    path === "/login" ||
    path === "/setup"
  ) {
    return NextResponse.next();
  }
  if (devOpen()) return NextResponse.next();

  const email = readSession(
    request.cookies.get("books_session")?.value,
    process.env.GOOGLE_OAUTH_CLIENT_SECRET || null,
  );
  if (email) return NextResponse.next();

  // Token callers of the review proxy skip the Google login redirect. Invalid
  // or missing bearer tokens never pass this check.
  if (isReviewProxyPath(path) && authorizationPresented(request.headers.get("authorization"))) {
    const bearer = reviewBearerAuthorized(request.headers.get("authorization"));
    if (!bearer.ok) {
      return NextResponse.json({ error: bearer.error }, { status: bearer.status });
    }
    return NextResponse.next();
  }

  if (!process.env.GOOGLE_OAUTH_CLIENT_ID) {
    return NextResponse.redirect(new URL("/setup", request.url));
  }
  return NextResponse.redirect(new URL("/login", request.url));
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
