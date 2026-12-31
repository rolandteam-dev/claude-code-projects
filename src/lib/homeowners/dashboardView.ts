/**
 * Record a homeowner dashboard view and, when it is real engagement, log it
 * to Follow Up Boss and consider a Hot homeowner task / alert.
 *
 * A view inside SCANNER_CLICK_WINDOW_SECONDS of lastEmailedAt is a likely
 * link-scanner hit: it is not stored as a view, not posted to FUB, and does
 * not create a task or agent alert.
 */
import { isFirstToday, sendHomeownerActivity } from "./fubActivity";
import { engagementTaskMinScore, maybeCreateEngagementTask, scoreWithCurrentView } from "./engagementTask";
import { notifyGrokbot, shouldNotifyHomeValueRepeat } from "@/lib/grokbot";
import { isLikelyScannerClick } from "./scannerWindow";
import { homeownerStore, type HomeownerStore } from "./store";

function distinctViewDays(views: string[] | undefined, windowDays: number): Set<string> {
  const cutoff = Date.now() - windowDays * 86_400_000;
  const days = new Set<string>();
  for (const v of views ?? []) {
    const t = Date.parse(v);
    if (Number.isFinite(t) && t >= cutoff) days.add(v.slice(0, 10));
  }
  return days;
}

export type DashboardViewResult = {
  ok: true;
  ignored?: "likely scanner";
  recorded: boolean;
  fubLogged: boolean;
  alertConsidered: boolean;
};

export async function handleDashboardView(
  token: string,
  opts: { store?: HomeownerStore; now?: Date } = {},
): Promise<DashboardViewResult> {
  const store = opts.store ?? homeownerStore();
  const at = opts.now ?? new Date();
  const homeowner = await store.getByToken(token);
  if (homeowner && isLikelyScannerClick(homeowner.lastEmailedAt, at)) {
    return { ok: true, ignored: "likely scanner", recorded: false, fubLogged: false, alertConsidered: false };
  }

  const firstViewToday = isFirstToday(homeowner?.views);
  const priorViews = [...(homeowner?.views ?? [])];
  await store.recordView(token, at.toISOString());
  let fubLogged = false;
  let repeatDays = 0;
  if (homeowner && firstViewToday) {
    await sendHomeownerActivity("dashboard-view", homeowner);
    fubLogged = true;

    const days = distinctViewDays(homeowner.views, 7);
    days.add(at.toISOString().slice(0, 10));
    repeatDays = days.size;
    if (days.size === 3) {
      await sendHomeownerActivity("repeat-viewer", homeowner);
    }
  }
  let alertConsidered = false;
  if (homeowner) {
    alertConsidered = true;
    await maybeCreateEngagementTask({ ...homeowner, views: priorViews });
    if (
      firstViewToday &&
      shouldNotifyHomeValueRepeat({
        repeatDays,
        score: scoreWithCurrentView(priorViews, at),
        hotAt: engagementTaskMinScore(),
      })
    ) {
      const day = at.toISOString().slice(0, 10);
      await notifyGrokbot({
        event: "home_value_repeat",
        fubPersonId: homeowner.fubPersonId,
        phone: homeowner.fubPersonId ? undefined : homeowner.phone,
        sourceId: `${token}:${day}`,
      });
    }
  }
  return { ok: true, recorded: true, fubLogged, alertConsidered };
}
