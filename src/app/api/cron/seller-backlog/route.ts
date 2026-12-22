import { NextResponse } from "next/server";
import { FUB_BASE, fubHeaders, personToHomeowner } from "@/lib/homeowners/fubMap";
import { isSellerCandidate, isSuppressedInFub, maybeSendSellerReport, sellerTag } from "@/lib/homeowners/sellerAuto";
import { homeownerStore } from "@/lib/homeowners/store";
import {
  backlogDailyBudget,
  backlogEmailBlockReason,
  backlogPauseReason,
  backlogStageBlockReason,
  backlogMode,
  backlogTickLimit,
  readBacklogConfig,
} from "@/lib/homeowners/sellerBacklog";
import { runAsBackgroundRepliers } from "@/lib/idx/repliersTraffic";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Reputation-safe backlog drip for existing Seller-tagged contacts.
 *
 * The new-lead path (webhook / fub-recent) keeps SELLER_AUTO_DAILY_CAP.
 * This cron spends only the backlog budget, spread across Pacific business
 * hours (one slice per hourly run — a missed hour is not burst later).
 * It pauses when the rolling hard-bounce or complaint rate exceeds the
 * configured thresholds. Dedupe, FUB suppression tags, and unsubscribes are
 * the same checks as the live send.
 *
 * OFF unless SELLER_BACKLOG_ENABLED === "true". An admin dry run
 * (`?key=ADMIN_TOKEN&dryRun=1`) counts without sending, even while off.
 * A real send also requires HOMEOWNER_EMAIL_ENABLED === "true".
 *
 * Contacts are pulled newest-updated first so recently touched people go
 * out before stale ones. ZIP eligibility is personToHomeowner, which keeps
 * the first 5 digits via normalizeZip (src/lib/homeowners/zip.ts).
 */
function authorized(req: Request): { ok: boolean; admin: boolean } {
  const params = new URL(req.url).searchParams;
  const cron = process.env.CRON_SECRET;
  const admin = process.env.ADMIN_TOKEN;
  if (admin && params.get("key") === admin) return { ok: true, admin: true };
  if (cron) {
    if (req.headers.get("authorization") === `Bearer ${cron}`) return { ok: true, admin: false };
    if (params.get("secret") === cron) return { ok: true, admin: false };
  }
  return { ok: false, admin: false };
}

function safeFubUrl(u: string | null): string | null {
  if (!u) return null;
  return u.startsWith(`${FUB_BASE}/`) ? u : null;
}

function bump(skips: Record<string, number>, reason: string) {
  skips[reason] = (skips[reason] ?? 0) + 1;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export async function GET(req: Request) {
  return runAsBackgroundRepliers(() => runSellerBacklog(req));
}

async function runSellerBacklog(req: Request) {
  const auth = authorized(req);
  if (!auth.ok) return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });

  const cfg = readBacklogConfig();
  const params = new URL(req.url).searchParams;
  const dryRun = params.get("dryRun") === "1";

  if (backlogMode(cfg, { admin: auth.admin, dryRun }) === "off") {
    return NextResponse.json({
      ok: true,
      mode: "off",
      skipped: "backlog drip off (set SELLER_BACKLOG_ENABLED=true). Preview: ?key=ADMIN_TOKEN&dryRun=1",
    });
  }

  const now = new Date();
  const { budget, week } = backlogDailyBudget(now, cfg);
  const store = homeownerStore();
  const alreadySent = await store.sellerBacklogSentToday();
  const signals = await store.emailSignalWindow(cfg.pauseWindowDays);
  const pause = backlogPauseReason(signals, cfg);
  const tick = backlogTickLimit({
    now,
    dailyBudget: budget,
    alreadySent,
    startHour: cfg.startHour,
    endHour: cfg.endHour,
  });

  const ramp = {
    week,
    dailyBudget: budget,
    startPerDay: cfg.startPerDay,
    maxPerDay: cfg.maxPerDay,
    weeklyGrowth: cfg.weeklyGrowth,
    startDate: cfg.startDate,
    hours: `${cfg.startHour}-${cfg.endHour}`,
    alreadySentToday: alreadySent,
    tickLimit: tick.send,
    tickReason: tick.reason,
  };

  if (pause && !dryRun) {
    return NextResponse.json({
      ok: true,
      mode: "paused",
      paused: pause,
      signals,
      windowDays: cfg.pauseWindowDays,
      ...ramp,
      sent: 0,
    });
  }

  if (!dryRun && tick.send === 0) {
    return NextResponse.json({
      ok: true,
      mode: "idle",
      skipped: tick.reason,
      signals,
      paused: pause,
      ...ramp,
      sent: 0,
    });
  }

  const key = process.env.FUB_API_KEY;
  if (!key) return NextResponse.json({ ok: false, error: "FUB_API_KEY not set", ...ramp }, { status: 200 });

  const maxPages = Math.min(Math.max(Number(params.get("pages") ?? 20) || 20, 1), 100);
  const headers = fubHeaders(key);
  // Newest activity first: recent and recently engaged contacts before stale ones.
  let pageUrl: string | null =
    `${FUB_BASE}/v1/people?limit=100&tags=${encodeURIComponent(sellerTag())}` +
    `&sort=-updated&fields=allFields`;

  let scanned = 0;
  let eligible = 0;
  let sent = 0;
  const skips: Record<string, number> = {};
  let moreToScan = false;
  let capped = false;

  try {
    for (let page = 0; page < maxPages && pageUrl; page++) {
      const res: Response = await fetch(pageUrl, { headers });
      if (!res.ok) {
        if (scanned > 0) break;
        return NextResponse.json({ ok: false, error: `FUB ${res.status}`, scanned, ...ramp }, { status: 502 });
      }
      const data: any = await res.json();
      const people: any[] = Array.isArray(data.people) ? data.people : [];
      if (people.length === 0) break;

      for (const person of people) {
        scanned++;
        if (!isSellerCandidate(person, true)) {
          bump(skips, "already sent");
          continue;
        }
        if (isSuppressedInFub(person)) {
          bump(skips, "suppressed in FUB");
          continue;
        }
        const stage = backlogStageBlockReason(person?.stage, cfg.skipStages);
        if (stage) {
          bump(skips, stage);
          continue;
        }
        const email = String(person?.emails?.[0]?.value ?? "");
        const blocked = backlogEmailBlockReason(email, person?.emails?.[0]?.status);
        if (blocked) {
          bump(skips, blocked);
          continue;
        }
        if (!personToHomeowner(person)) {
          bump(skips, "needs a valid email and a Nevada address with ZIP");
          continue;
        }
        eligible++;
        if (dryRun || pause || sent >= tick.send || capped) continue;

        try {
          const r = await maybeSendSellerReport(person, {
            manual: true,
            lane: "backlog",
            backlogLimit: budget,
          });
          if (r.status === "sent") sent++;
          else {
            bump(skips, r.reason ?? r.status);
            if ((r.reason ?? "").includes("backlog daily cap")) capped = true;
          }
        } catch (e) {
          bump(skips, String(e));
        }
      }

      pageUrl = safeFubUrl(data?._metadata?.nextLink ?? null);
      if (!dryRun && (sent >= tick.send || capped)) {
        moreToScan = !!pageUrl;
        break;
      }
      if (page === maxPages - 1 && pageUrl) moreToScan = true;
    }
  } catch (e) {
    return NextResponse.json({ ok: false, error: String(e), scanned, sent, ...ramp }, { status: 502 });
  }

  return NextResponse.json({
    ok: true,
    mode: dryRun ? "dry-run" : "send",
    scanned,
    eligibleFound: eligible,
    sent: dryRun ? 0 : sent,
    wouldSend: dryRun ? Math.min(eligible, tick.send) : sent,
    skips,
    moreToScan,
    paused: pause,
    signals,
    windowDays: cfg.pauseWindowDays,
    ...ramp,
    note: dryRun
      ? "dry run — nothing sent. eligibleFound counts this scan only; raise ?pages= to look further. wouldSend is this hour's slice (0 outside business hours)."
      : undefined,
  });
}
/* eslint-enable @typescript-eslint/no-explicit-any */
