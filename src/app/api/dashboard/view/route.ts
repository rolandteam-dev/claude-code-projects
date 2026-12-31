import { NextResponse } from "next/server";
import { handleDashboardView } from "@/lib/homeowners/dashboardView";

export const runtime = "nodejs";

/**
 * Logs a homeowner dashboard view — the raw engagement signal behind the
 * behavioral propensity score. Fire-and-forget from the dashboard on load.
 *
 * Also writes the view to Follow Up Boss as an event, because a view recorded
 * only here is invisible to the agents' saved calling filters. Throttled to the
 * first view of each day: a homeowner refreshing the page should be one signal,
 * not ten. The read happens before recordView so today's own view doesn't
 * suppress its own event.
 *
 * The Hot badge on /admin/recipients is NOT this event. It is a local score.
 * Crossing it creates a Follow Up Boss task through maybeCreateEngagementTask,
 * which stays off until ENGAGEMENT_TASK_ENABLED=true. That same claim emails
 * the user who received the task, once per cooldown, when
 * AGENT_ALERTS_ENABLED=true.
 *
 * A view within 90 seconds of the person's last home value send is treated as
 * a link-scanner hit and is not logged as engagement.
 */
export async function POST(req: Request) {
  let token: string | undefined;
  try {
    ({ token } = (await req.json()) as { token?: string });
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }
  if (!token) return NextResponse.json({ ok: false }, { status: 400 });
  try {
    await handleDashboardView(token);
  } catch {
    // Never let engagement logging break the page.
  }
  return NextResponse.json({ ok: true });
}
