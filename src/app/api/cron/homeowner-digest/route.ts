import { NextResponse } from "next/server";
import { homeownerStore, hasEngaged } from "@/lib/homeowners/store";
import { valueHome } from "@/lib/homeowners/nvValue";
import { sendValueEmail } from "@/lib/homeowners/email";
import { isEligible } from "@/lib/homeowners/eligibility";
import { loadFubUnsubscribedIndex } from "@/lib/homeowners/fubUnsubscribed";
import { skipFubUnsubscribed } from "@/lib/homeowners/digestSelect";
import { runAsBackgroundRepliers } from "@/lib/idx/repliersTraffic";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Periodic homeowner digest: for each subscriber due for an update, refresh the
 * AVM estimate (Repliers), append it to history, send the value email (Resend),
 * and mark them emailed. Wired to a schedule via vercel.json cron.
 *
 * Auth: requires CRON_SECRET. Vercel Cron sends it as a Bearer token; manual
 * runs can pass ?secret=. If CRON_SECRET is unset the endpoint refuses, so it
 * can never be triggered anonymously.
 */
/**
 * "cron" = Vercel's scheduler (Bearer CRON_SECRET) or a manual ?secret= run.
 * "admin" = a manual run with ?key=ADMIN_TOKEN. CRON_SECRET is stored as a
 * write-only Vercel secret, so nobody can read it back to run the warm-up by
 * hand; the admin key covers that. Admin runs DRY-RUN BY DEFAULT and only send
 * with an explicit &send=1, so a pasted URL can never mail the list by accident.
 */
function authorizedAs(req: Request): "cron" | "admin" | null {
  const url = new URL(req.url);
  const secret = process.env.CRON_SECRET;
  if (secret) {
    if (req.headers.get("authorization") === `Bearer ${secret}`) return "cron";
    if (url.searchParams.get("secret") === secret) return "cron";
  }
  const admin = process.env.ADMIN_TOKEN;
  if (admin && url.searchParams.get("key") === admin) return "admin";
  return null;
}

async function run(req: Request) {
  const via = authorizedAs(req);
  if (!via) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  const url = new URL(req.url);
  // The scheduled digest mails the whole imported database, so it has its own
  // switch: turning on HOMEOWNER_EMAIL_ENABLED (seller home reports, welcome
  // emails) must not start it. Manual admin runs are unaffected.
  if (via === "cron" && process.env.HOMEOWNER_DIGEST_ENABLED !== "true") {
    return NextResponse.json({ ok: true, skipped: "digest off (set HOMEOWNER_DIGEST_ENABLED=true to run)" });
  }
  // Per-homeowner cadence: re-mail once their last send is older than this many
  // days. 7 = weekly. The cron runs daily; each person is mailed at most once a week.
  const days = Number(url.searchParams.get("days") ?? 7);
  const dryRun =
    url.searchParams.get("dryRun") === "1" || (via === "admin" && url.searchParams.get("send") !== "1");

  // Batch cap: never run all ~34k due rows inside a 60s function (it would time
  // out and blast a brand-new sending domain). ?limit= wins, else
  // HOMEOWNER_DIGEST_BATCH, else 50; hard max 1000.
  const limitRaw = Number(url.searchParams.get("limit") ?? process.env.HOMEOWNER_DIGEST_BATCH ?? 50);
  const limit = Math.min(Math.max(Number.isFinite(limitRaw) ? Math.trunc(limitRaw) : 50, 0), 1000);

  const store = homeownerStore();

  // Segment targeting for a safe warm-up: send to your warmest people first.
  //   ?source=home-value,fub  — only these record sources (comma-separated)
  //   ?engaged=1              — only homeowners who have opened their dashboard
  const sourceParam = (url.searchParams.get("source") ?? "").trim();
  const sources = sourceParam ? new Set(sourceParam.split(",").map((s) => s.trim()).filter(Boolean)) : null;
  const engagedOnly = url.searchParams.get("engaged") === "1";

  // Warm-first (default): stop the recurring blast to people who never engage —
  // they tank deliverability for everyone else. A contact who has already had
  // HOMEOWNER_DIGEST_COLD_CAP digests (default 3) and has NEVER opened their
  // dashboard is held back until a deliberate win-back. Engaged contacts, and
  // newer ones still inside their first few touches, keep going. `?all=1` ignores
  // this and reaches the whole eligible list.
  const includeCold = url.searchParams.get("all") === "1";
  const coldCap = Math.max(1, Math.trunc(Number(process.env.HOMEOWNER_DIGEST_COLD_CAP ?? 3)) || 3);
  const warmFirst = !includeCold && !engagedOnly;

  // Push the batch cap into the query so we don't load ~22k eligible rows just to
  // send 50 (SQL also orders engaged-first + filters obvious ineligibles). When a
  // filter is active, over-fetch a bounded working set so it can still fill the
  // batch after the in-app filters run.
  const hasSegment = !!sources || engagedOnly || warmFirst;
  const fetchLimit = hasSegment ? Math.min(2000, Math.max(limit * 20, 500)) : limit;
  const due = await store.listDueForEmail(Number.isFinite(days) ? days : 14, fetchLimit);

  // Enforce eligibility at send time so rows already in the table (out-of-state
  // / junk email) can never be mailed, independent of import-time filtering.
  let eligibleList = due.filter((h) => isEligible({ email: h.email, state: h.state, zip: h.zip }));
  const skippedIneligible = due.length - eligibleList.length;
  if (sources) eligibleList = eligibleList.filter((h) => sources.has(h.source));
  if (engagedOnly) eligibleList = eligibleList.filter((h) => hasEngaged(h));

  // Honor the Follow Up Boss Unsubscribed tag even when the store still has
  // subscribed=true (the FUB import used to preserve that flag). Read-only:
  // dry-run and live selection both skip these rows; this path does not write
  // subscribed and does not post FUB events.
  const unsubscribed = await loadFubUnsubscribedIndex();
  const unsubSkip = skipFubUnsubscribed(eligibleList, unsubscribed);
  eligibleList = unsubSkip.kept;
  const skippedUnsubscribed = unsubSkip.skipped.length;

  // Hold back the chronically-unengaged (engaged OR still within the first
  // coldCap touches survive).
  let skippedCold = 0;
  if (warmFirst) {
    const before = eligibleList.length;
    eligibleList = eligibleList.filter((h) => hasEngaged(h) || (h.emailCount ?? 0) < coldCap);
    skippedCold = before - eligibleList.length;
  }

  const batch = eligibleList.slice(0, limit);
  const remaining = Math.max(0, eligibleList.length - batch.length);

  let refreshed = 0;
  let emailed = 0;
  const errors: string[] = [];

  for (const h of batch) {
    try {
      const { estimate: est, facts } = await valueHome(h);
      if (facts && !dryRun) await store.updateFacts(h.token, facts);
      if (est) {
        if (!dryRun) await store.addEstimate(h.token, est);
        // reflect the new estimate locally so the email shows it
        h.estimates.push(est);
        refreshed++;
      }
      if (!dryRun) {
        const r = await sendValueEmail(h);
        if (r.sent) {
          await store.markEmailed(h.token);
          emailed++;
        } else if (r.reason) {
          errors.push(`${h.token}: ${r.reason}`);
        }
      }
    } catch (e) {
      errors.push(`${h.token}: ${String(e)}`);
    }
  }

  return NextResponse.json({
    ok: true,
    due: due.length,
    eligible: eligibleList.length,
    skippedIneligible,
    skippedUnsubscribed,
    fubUnsubscribedLookup: unsubscribed.ok ? "ok" : unsubscribed.error ?? "failed",
    skippedCold,
    segment: { source: sourceParam || null, engagedOnly, warmFirst, coldCap },
    limit,
    attempted: batch.length,
    refreshed,
    emailed,
    remaining,
    dryRun,
    via,
    errors: errors.slice(0, 10),
  });
}

export async function GET(req: Request) {
  return runAsBackgroundRepliers(() => run(req));
}
export async function POST(req: Request) {
  return runAsBackgroundRepliers(() => run(req));
}
