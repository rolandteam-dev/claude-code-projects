import { NextResponse } from "next/server";
import { homeownerStore } from "@/lib/homeowners/store";
import { valueHome, backfillAction } from "@/lib/homeowners/nvValue";
import { publicRecordsConfigured } from "@/lib/idx/publicRecords";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Re-value backfill — fill in home values for the homeowners that have none yet.
 *
 * Phase 1 (public-records fallback) + Phase 2 (provider AVM) let `valueHome`
 * price homes that aren't on the MLS. New leads get valued on the fly at
 * send/dashboard time; this sweep catches up the EXISTING rows that were imported
 * without a value. It only computes + stores estimates — it sends NO email.
 *
 * Targets only the eligible un-valued subset (NV ZIP + valid email, no estimate)
 * — not the whole database — so cost is bounded to the real gap. Each valued home
 * is one provider lookup; beds/baths/sqft are cached, so it's paid once per home.
 *
 * Conservative, like the other write crons:
 *   - OFF on schedule by default: the scheduled run no-ops unless
 *     REVALUE_BACKFILL_ENABLED === "true".
 *   - Admin `?key=` runs DRY-RUN by default (count only — no lookups, no cost);
 *     add `&apply=1` to actually compute + store this run's batch.
 *   - Throttled by REVALUE_BACKFILL_PER_RUN (default 25) and a ~50s time budget.
 *   - A home we try and CAN'T value is marked (value_checked_at) and skipped for
 *     REVALUE_RECHECK_DAYS (default 90), so the backfill TERMINATES instead of
 *     re-looking-up unvaluable homes every run and burning provider quota.
 *
 * Auth: CRON_SECRET (Vercel Cron / `?secret=`) or ADMIN_TOKEN (`?key=`).
 * Preview (no cost): /api/cron/revalue-backfill?key=ADMIN_TOKEN&dryRun=1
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

function perRunCap(url: URL): number {
  const raw = Number(url.searchParams.get("limit") ?? process.env.REVALUE_BACKFILL_PER_RUN ?? 25);
  return Number.isFinite(raw) && raw > 0 ? Math.min(Math.trunc(raw), 500) : 25;
}

async function run(req: Request) {
  const via = authorizedAs(req);
  if (!via) return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });

  const url = new URL(req.url);
  // Scheduled runs do nothing until explicitly enabled; an admin key can always
  // run (so you can dry-run a preview, or value a batch by hand with &apply=1).
  if (via === "cron" && process.env.REVALUE_BACKFILL_ENABLED !== "true") {
    return NextResponse.json({ ok: true, skipped: "backfill off (set REVALUE_BACKFILL_ENABLED=true to run on schedule)" });
  }
  // Dry-run by default for admin: count only, no provider lookups, no cost.
  const dryRun = url.searchParams.get("dryRun") === "1" || (via === "admin" && url.searchParams.get("apply") !== "1");
  const perRun = perRunCap(url);
  // Cooldown: a home we tried and couldn't value is skipped for this many days, so
  // unvaluable homes aren't re-looked-up (and re-paid for) every run.
  const recheckDays = Math.max(1, Math.trunc(Number(process.env.REVALUE_RECHECK_DAYS ?? 90)) || 90);
  const recheckCutoffIso = new Date(Date.now() - recheckDays * 86_400_000).toISOString();
  const store = homeownerStore();

  const needingValue = await store.countNeedingValue(recheckCutoffIso);
  if (dryRun) {
    return NextResponse.json({
      ok: true,
      mode: "dry-run",
      needingValue,
      perRun,
      note: "no lookups, no cost. Admin: add &apply=1 to value this run's batch; scheduled runs need REVALUE_BACKFILL_ENABLED=true. ~1 provider lookup per home attempted. Excludes homes tried in the last REVALUE_RECHECK_DAYS.",
      recheckDays,
      via,
    });
  }

  // Refuse to run without a configured provider. Otherwise every off-MLS home would
  // return "not_in_mls" WITHOUT any real lookup and get marked value-checked — a
  // 90-day cooldown across the whole backlog from a misconfiguration. (Dry-run above
  // never marks, so it's allowed to preview the count regardless.)
  if (!publicRecordsConfigured()) {
    return NextResponse.json({
      ok: false,
      error:
        "provider not configured — refusing to run so no home is marked value-checked without a real lookup. Set PROPERTY_DATA_PROVIDER + PROPERTY_DATA_API_KEY, then retry.",
      needingValue,
      perRun,
      via,
    });
  }

  const batch = await store.listNeedingValue(perRun, recheckCutoffIso);
  const startedAt = Date.now();
  const timeBudgetMs = 50_000;
  let attempted = 0;
  let valued = 0;
  let stillNone = 0; // definitively unvaluable → marked for the cooldown window
  let skipped = 0; // left untouched (e.g. out_of_state)
  let aborted = false;
  let abortReason = "";
  const errors: string[] = [];
  for (const h of batch) {
    if (Date.now() - startedAt > timeBudgetMs) break; // stay inside the function limit
    attempted++;
    let result;
    try {
      result = await valueHome(h);
    } catch (e) {
      // valueHome converts known provider outages to a reason; an unexpected throw
      // is treated the same way — stop the run, do NOT mark this home.
      aborted = true;
      abortReason = `${h.token}: ${String(e).slice(0, 180)}`;
      break;
    }
    if (result.facts) await store.updateFacts(h.token, result.facts);
    const action = backfillAction(result);
    if (action === "value" && result.estimate) {
      await store.addEstimate(h.token, result.estimate);
      valued++;
    } else if (action === "abort") {
      // Provider rate-limited / erroring / timed out / bad key — stop early and do
      // NOT mark, so a transient outage never starts a cooldown or burns the batch.
      aborted = true;
      abortReason = result.detail ? `provider unavailable: ${result.detail}` : "provider unavailable";
      break;
    } else if (action === "cooldown") {
      // Definitively unvaluable (no MLS, no public record, no AVM) — mark it so we
      // skip it for REVALUE_RECHECK_DAYS instead of re-looking-it-up every run.
      await store.markValueChecked(h.token);
      stillNone++;
    } else {
      skipped++; // out_of_state etc — leave the row untouched
    }
  }

  return NextResponse.json({
    ok: true,
    mode: "backfill",
    needingValue,
    perRun,
    attempted,
    valued,
    stillNone,
    skipped,
    aborted,
    ...(aborted ? { abortReason } : {}),
    recheckDays,
    remaining: Math.max(0, needingValue - valued - stillNone),
    via,
    ...(aborted
      ? {
          note: "stopped early on a provider error/timeout/rate-limit — the home that failed was NOT marked value-checked; re-run after the provider recovers.",
        }
      : {}),
    errors: errors.slice(0, 10),
  });
}

export async function GET(req: Request) {
  return run(req);
}
export async function POST(req: Request) {
  return run(req);
}
