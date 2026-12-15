import { NextResponse } from "next/server";

export function GET() {
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
  const base = process.env.APP_BASE_URL || "http://127.0.0.1:3210";
  if (!clientId) return NextResponse.redirect(new URL("/setup", base));
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", `${base}/api/auth/callback`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email");
  url.searchParams.set("prompt", "select_account");
  return NextResponse.redirect(url);
}
