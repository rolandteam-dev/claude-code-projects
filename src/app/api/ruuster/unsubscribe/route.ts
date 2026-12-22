import { handleRuusterClick, confirmationHtml } from "@/lib/ruuster/click";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

async function unsubscribe(token: string | null, req: Request) {
  return handleRuusterClick({
    token,
    userAgent: req.headers.get("user-agent"),
    headers: req.headers,
    confirm: true,
  });
}

export async function GET(req: Request) {
  const token = new URL(req.url).searchParams.get("t");
  const result = await unsubscribe(token, req);
  if (!result.ok) return html(confirmationHtml(result.message), result.status);
  return html(confirmationHtml("You are unsubscribed from these listing emails."));
}

/** RFC 8058 one-click unsubscribe. Must succeed without a confirmation step. */
export async function POST(req: Request) {
  const token = new URL(req.url).searchParams.get("t");
  await unsubscribe(token, req);
  return new Response(null, { status: 200 });
}
