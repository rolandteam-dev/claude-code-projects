import { NextRequest, NextResponse } from "next/server";

import { bearerToken, financeTokenConfigured, tokensMatch } from "@/lib/ingestAuth";

export async function proxyIngest(request: NextRequest, apiPath: string) {
  const expected = financeTokenConfigured();
  if (!expected) {
    return NextResponse.json({ error: "BOOKS_API_TOKEN is not configured" }, { status: 403 });
  }
  const presented = bearerToken(request.headers.get("authorization"));
  if (!presented) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!tokensMatch(presented, expected)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const api = process.env.BOOKS_API_URL || "http://127.0.0.1:8000";
  const headers = new Headers();
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);
  headers.set("authorization", `Bearer ${presented}`);

  const response = await fetch(`${api}${apiPath}`, {
    method: "POST",
    headers,
    body: await request.arrayBuffer(),
    cache: "no-store",
  });
  const out = new Headers();
  const type = response.headers.get("content-type");
  if (type) out.set("content-type", type);
  return new NextResponse(await response.arrayBuffer(), { status: response.status, headers: out });
}
