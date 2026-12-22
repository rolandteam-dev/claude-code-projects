import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";

import { authorizationPresented, reviewBearerAuthorized } from "@/lib/proxyAuth";
import { devOpen, readSession } from "@/lib/session";

async function sessionEmail(): Promise<string | null> {
  const jar = await cookies();
  return readSession(jar.get("books_session")?.value, process.env.GOOGLE_OAUTH_CLIENT_SECRET || null);
}

async function authorize(request: NextRequest): Promise<NextResponse | null> {
  if (devOpen()) return null;
  if (await sessionEmail()) return null;

  const authorization = request.headers.get("authorization");
  if (!authorizationPresented(authorization)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const bearer = reviewBearerAuthorized(authorization);
  if (!bearer.ok) {
    return NextResponse.json({ error: bearer.error }, { status: bearer.status });
  }
  return null;
}

async function forward(request: NextRequest, path: string[], method: string) {
  const denied = await authorize(request);
  if (denied) return denied;
  const api = process.env.BOOKS_API_URL || "http://127.0.0.1:8000";
  const headers = new Headers();
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);
  if (process.env.BOOKS_API_TOKEN) {
    headers.set("authorization", `Bearer ${process.env.BOOKS_API_TOKEN}`);
  }
  const response = await fetch(`${api}/api/${path.join("/")}${request.nextUrl.search}`, {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : await request.arrayBuffer(),
    cache: "no-store",
  });
  const out = new Headers();
  const type = response.headers.get("content-type");
  if (type) out.set("content-type", type);
  const disposition = response.headers.get("content-disposition");
  if (disposition) out.set("content-disposition", disposition);
  return new NextResponse(await response.arrayBuffer(), { status: response.status, headers: out });
}

type Ctx = { params: Promise<{ path: string[] }> };

export async function GET(request: NextRequest, ctx: Ctx) {
  const { path } = await ctx.params;
  return forward(request, path, "GET");
}

export async function POST(request: NextRequest, ctx: Ctx) {
  const { path } = await ctx.params;
  return forward(request, path, "POST");
}
