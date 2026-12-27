import { NextResponse } from "next/server";
import {
  sendWelcomeEmail,
  renderWelcomeEmailHtml,
  renderWelcomeEmailText,
  welcomeEmailSubject,
} from "@/lib/homeowners/email";
import type { Homeowner } from "@/lib/homeowners/store";

export const runtime = "nodejs";

/**
 * Admin test of the WELCOME email. ADMIN_TOKEN-gated.
 *
 *  - ?preview=1  → renders the exact email HTML inline (no send). Works even when
 *                  HOMEOWNER_EMAIL_ENABLED is off, so you can always eyeball it.
 *  - ?text=1     → the plain-text alternative.
 *  - ?estimate=0 → the no-estimate variant (asks for beds, baths, and square footage).
 *  - ?reason=seller-lead → seller-invite footer copy.
 *  - ?to=you@x   → sends ONE live welcome email to that address only. Nothing is
 *                  stored and no contact is touched. It only actually sends when
 *                  HOMEOWNER_EMAIL_ENABLED === "true".
 *
 * Usage:
 *   /api/admin/email-test?key=ADMIN_TOKEN&preview=1
 *   /api/admin/email-test?key=ADMIN_TOKEN&preview=1&estimate=0
 *   /api/admin/email-test?key=ADMIN_TOKEN&to=you@example.com
 *
 * If a live send returns {"sent": false}, the "reason" tells you why:
 *  - "sending disabled ..."  → HOMEOWNER_EMAIL_ENABLED isn't "true" yet
 *  - "email not configured"  → RESEND_API_KEY or HOMEOWNER_FROM_EMAIL missing
 *  - a Resend error string   → usually the sending domain isn't verified yet
 */
function sample(params: URLSearchParams, to: string): Homeowner {
  const now = new Date().toISOString();
  const withEstimate = params.get("estimate") !== "0";
  return {
    id: "email-test",
    token: "email-test",
    firstName: (params.get("firstName") ?? "Sarah").trim() || "Sarah",
    lastName: "",
    email: to,
    address: (params.get("address") ?? "1234 Sample Ave").trim() || "1234 Sample Ave",
    city: (params.get("city") ?? "Las Vegas").trim() || "Las Vegas",
    state: "NV",
    zip: (params.get("zip") ?? "89148").trim() || "89148",
    subscribed: true,
    source: "email-test",
    createdAt: now,
    updatedAt: now,
    estimates: withEstimate ? [{ date: now.slice(0, 10), value: 625000, low: 595000, high: 655000 }] : [],
    views: [],
  };
}

function welcomeReason(params: URLSearchParams): "requested" | "seller-lead" {
  return params.get("reason") === "seller-lead" ? "seller-lead" : "requested";
}

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  if (!process.env.ADMIN_TOKEN || params.get("key") !== process.env.ADMIN_TOKEN) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const reason = welcomeReason(params);
  const previewTo = (params.get("to") ?? "preview@example.com").trim() || "preview@example.com";

  if (params.get("preview") === "1") {
    return new NextResponse(renderWelcomeEmailHtml(sample(params, previewTo), reason), {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  if (params.get("text") === "1") {
    return new NextResponse(renderWelcomeEmailText(sample(params, previewTo), reason), {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const to = (params.get("to") ?? "").trim();
  if (!to || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) {
    return NextResponse.json(
      { ok: false, error: "add ?preview=1 to view it, or a valid ?to= to send a live sample" },
      { status: 400 },
    );
  }

  const h = sample(params, to);
  const result = await sendWelcomeEmail(h, { reason });
  return NextResponse.json({
    ok: result.sent,
    to,
    from: process.env.HOMEOWNER_FROM_EMAIL ?? "Mike Roland <mike@therolandteam.com> (default)",
    subject: welcomeEmailSubject(h),
    emailEnabled: process.env.HOMEOWNER_EMAIL_ENABLED === "true",
    ...result,
  });
}
