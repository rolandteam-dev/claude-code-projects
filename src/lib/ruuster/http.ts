/**
 * Shared HomeAlerts click and unsubscribe HTTP handlers.
 * Public routes live at /api/home-alerts/*; /api/ruuster/* stays as an alias.
 */
import { confirmationHtml, handleRuusterClick, landingHtml } from "./click";

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

export async function homeAlertsGoGet(req: Request): Promise<Response> {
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

export async function homeAlertsGoPost(req: Request): Promise<Response> {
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

async function unsubscribe(token: string | null, req: Request) {
  return handleRuusterClick({
    token,
    userAgent: req.headers.get("user-agent"),
    headers: req.headers,
    confirm: true,
  });
}

export async function homeAlertsUnsubscribeGet(req: Request): Promise<Response> {
  const token = new URL(req.url).searchParams.get("t");
  const result = await unsubscribe(token, req);
  if (!result.ok) return html(confirmationHtml(result.message), result.status);
  return html(confirmationHtml("You are unsubscribed from these listing emails."));
}

/** RFC 8058 one-click unsubscribe. Must succeed without a confirmation step. */
export async function homeAlertsUnsubscribePost(req: Request): Promise<Response> {
  const token = new URL(req.url).searchParams.get("t");
  await unsubscribe(token, req);
  return new Response(null, { status: 200 });
}
