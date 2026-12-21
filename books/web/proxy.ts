import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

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
  if (!process.env.GOOGLE_OAUTH_CLIENT_ID) {
    return NextResponse.redirect(new URL("/setup", request.url));
  }
  const email = readSession(
    request.cookies.get("books_session")?.value,
    process.env.GOOGLE_OAUTH_CLIENT_SECRET || null,
  );
  if (!email) return NextResponse.redirect(new URL("/login", request.url));
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
