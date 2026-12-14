import { NextResponse } from "next/server";

export function POST() {
  const base = process.env.APP_BASE_URL || "http://127.0.0.1:3210";
  const response = NextResponse.redirect(new URL("/login", base));
  response.cookies.set("books_session", "", { path: "/", maxAge: 0 });
  return response;
}
