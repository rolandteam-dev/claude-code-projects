import { handleRuusterClick, landingHtml, confirmationHtml } from "@/lib/ruuster/click";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

export async function GET(req: Request) {
  const token = new URL(req.url).searchParams.get("t");
  const result = await handleRuusterClick({
    token,
    userAgent: req.headers.get("user-agent"),
    headers: req.headers,
  });
  if (!result.ok) return html(confirmationHtml(result.message), result.status);
  if (result.action === "pause") return html(confirmationHtml("Alerts are paused. You will not get more of these emails."));
  if (result.action === "unsubscribe") return html(confirmationHtml("You are unsubscribed from these listing emails."));
  if (result.landing) return html(landingHtml(result.destination, token ?? ""));
  return Response.redirect(result.destination, 302);
}

export async function POST(req: Request) {
  let token: string | null = null;
  const contentType = req.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const body = (await req.json().catch(() => null)) as { t?: unknown } | null;
    token = typeof body?.t === "string" ? body.t : null;
  } else {
    token = new URL(req.url).searchParams.get("t");
  }
  const result = await handleRuusterClick({
    token,
    userAgent: req.headers.get("user-agent"),
    headers: req.headers,
    confirm: true,
  });
  if (!result.ok) return Response.json({ ok: false }, { status: result.status });
  return Response.json({ ok: true, recorded: result.recorded, destination: result.destination });
}
