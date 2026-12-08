import { NextResponse } from "next/server";
import { homeownerStore } from "@/lib/homeowners/store";
import { isFirstToday, sendHomeownerActivity } from "@/lib/homeowners/fubActivity";
import { engagementTaskMinScore, maybeCreateEngagementTask, scoreWithCurrentView } from "@/lib/homeowners/engagementTask";
import { notifyGrokbot, shouldNotifyHomeValueRepeat } from "@/lib/grokbot";

export const runtime = "nodejs";

/** Distinct calendar days (UTC) with a view inside the last `windowDays`. */
function distinctViewDays(views: string[] | undefined, windowDays: number): Set<string> {
  const cutoff = Date.now() - windowDays * 86_400_000;
  const days = new Set<string>();
  for (const v of views ?? []) {
    const t = Date.parse(v);
    if (Number.isFinite(t) && t >= cutoff) days.add(v.slice(0, 10));
  }
  return days;
}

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
 * AGENT_ALERTS_ENABLED=true. Snapshot views before recordView: the memory
 * driver mutates the same array, and the task scorer must count this view once.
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
    const store = homeownerStore();
    const homeowner = await store.getByToken(token);
    const firstViewToday = isFirstToday(homeowner?.views);
    const priorViews = [...(homeowner?.views ?? [])];
    await store.recordView(token);
    let repeatDays = 0;
    if (homeowner && firstViewToday) {
      await sendHomeownerActivity("dashboard-view", homeowner);

      // Repeat viewer: one Follow Up Boss event when they cross 3 distinct
      // viewing days in the last 7 (counting today). Distinct days — not raw
      // loads — so refreshes don't inflate it. Only on the first view of the
      // day, and only at exactly 3, so it can't re-fire on later visits.
      // The agent email is not this event. It goes out with the hot-engagement
      // task, on the score cutoff and that task's cooldown.
      const days = distinctViewDays(homeowner.views, 7);
      days.add(new Date().toISOString().slice(0, 10)); // ensure today is counted (driver-agnostic)
      repeatDays = days.size;
      if (days.size === 3) {
        await sendHomeownerActivity("repeat-viewer", homeowner);
      }
    }
    if (homeowner) {
      await maybeCreateEngagementTask({ ...homeowner, views: priorViews });
      if (
        firstViewToday &&
        shouldNotifyHomeValueRepeat({
          repeatDays,
          score: scoreWithCurrentView(priorViews),
          hotAt: engagementTaskMinScore(),
        })
      ) {
        const day = new Date().toISOString().slice(0, 10);
        await notifyGrokbot({
          event: "home_value_repeat",
          fubPersonId: homeowner.fubPersonId,
          phone: homeowner.fubPersonId ? undefined : homeowner.phone,
          sourceId: `${token}:${day}`,
        });
      }
    }
  } catch {
    // Never let engagement logging break the page.
  }
  return NextResponse.json({ ok: true });
}
