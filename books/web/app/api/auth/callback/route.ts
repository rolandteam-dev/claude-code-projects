import { NextRequest, NextResponse } from "next/server";

import { signSession } from "@/lib/session";

export async function GET(request: NextRequest) {
  const base = process.env.APP_BASE_URL || "http://127.0.0.1:3210";
  const code = request.nextUrl.searchParams.get("code");
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
  const secret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  if (!code || !clientId || !secret) {
    return NextResponse.redirect(new URL("/login?error=config", base));
  }
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: secret,
      redirect_uri: `${base}/api/auth/callback`,
      grant_type: "authorization_code",
    }),
  });
  if (!tokenRes.ok) return NextResponse.redirect(new URL("/login?error=token", base));
  const token = (await tokenRes.json()) as { access_token?: string };
  const infoRes = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: { authorization: `Bearer ${token.access_token || ""}` },
  });
  if (!infoRes.ok) return NextResponse.redirect(new URL("/login?error=profile", base));
  const info = (await infoRes.json()) as { email?: string };
  const email = (info.email || "").toLowerCase();
  const allow = (process.env.AUTH_ALLOWED_EMAILS || "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (!email || !allow.includes(email)) {
    return NextResponse.redirect(new URL("/login?error=denied", base));
  }
  const response = NextResponse.redirect(new URL("/", base));
  response.cookies.set("books_session", signSession(email, secret), {
    httpOnly: true,
    sameSite: "lax",
    secure: base.startsWith("https"),
    path: "/",
    maxAge: 60 * 60 * 12,
  });
  return response;
}
