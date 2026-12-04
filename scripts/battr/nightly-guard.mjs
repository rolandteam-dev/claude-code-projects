#!/usr/bin/env node
/**
 * Once-per-audit-day guard for the NIGHTLY audit.
 *
 * Why this exists: the nightly audit can now be started by two things — the
 * GitHub `schedule` (best effort; it starts hours late or not at all) and a
 * Vercel cron that calls `workflow_dispatch` (reliable). Both are kept, so
 * either can lose the race and neither may produce a second batch of sweeps
 * for the same audit evening.
 *
 * Two rules, applied only to AUTOMATED starts (the schedule, or a dispatch
 * carrying trigger=vercel-cron). A hand-started run is never blocked: the dry
 * runs, single-lead tests and `undo` people start on purpose are not nightly
 * runs.
 *
 *   1. ONCE PER DAY. A marker file, battr-logs/nightly/<audit day>.json, is
 *      committed with the audit trail after a nightly (or manual LIVE full)
 *      audit succeeds. If it already exists for this audit day, skip.
 *
 *   2. NOT STALE. An automated start between 7 AM and 5 PM Pacific is a late
 *      ghost of LAST night's slot (GitHub once started the 02:00 UTC run at
 *      10:20 AM PT). `auditDate` would file it under the new day, and it would
 *      then take that day's batch and make the real 7 PM run skip. So skip it.
 *      Any start from 5 PM to 7 AM PT is on time for the evening it belongs to
 *      (the 02:00 UTC schedule is 6 PM PST / 7 PM PDT; Vercel's 03:00 UTC is
 *      7 PM PST / 8 PM PDT).
 *
 * The audit day is `auditDate(now)` from schedule.mjs — the same function the
 * engine itself uses, so the guard and the audit always agree which evening a
 * run belongs to.
 *
 * CLI (used by .github/workflows/battr-audit.yml):
 *   node scripts/battr/nightly-guard.mjs check   # prints run=true|false to $GITHUB_OUTPUT
 *   node scripts/battr/nightly-guard.mjs mark    # writes the marker for this audit day
 * Env: GITHUB_EVENT_NAME, BATTR_TRIGGER, BATTR_LOG_DIR (optional), BATTR_NOW (tests).
 */
import { existsSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { auditDate, clockNow } from "./schedule.mjs";

const TZ = "America/Los_Angeles";

/** Automated starts are the GitHub schedule and the Vercel-cron dispatch. */
export function isAutomated({ event, trigger }) {
  return event === "schedule" || trigger === "vercel-cron";
}

/** YYYY-MM-DD of the audit evening a start at `now` belongs to (Pacific). */
export function nightlyDay(now = clockNow()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(auditDate(now));
}

/** Pacific hour (0-23) of an instant. */
function ptHour(now) {
  const h = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "2-digit", hourCycle: "h23" }).format(now);
  return Number(h);
}

/** True for a start from 7 AM to 5 PM Pacific — too late for last night, too early for tonight. */
export function isStaleStart(now = clockNow()) {
  const h = ptHour(now);
  return h >= 7 && h < 17;
}

export const MARKER_DIR = "nightly";

export function markerPath(logDir, day) {
  return join(logDir, MARKER_DIR, `${day}.json`);
}

/**
 * Decide whether this start should run the audit.
 * `markerExists` is injected so the rule is testable without a filesystem.
 * Returns { run, day, reason }.
 */
export function decideNightly({ event, trigger, now = clockNow(), markerExists }) {
  const day = nightlyDay(now);
  if (!isAutomated({ event, trigger })) return { run: true, day, reason: "manual start — the guard does not apply" };
  if (isStaleStart(now)) {
    return { run: false, day, reason: `stale automated start (${now.toISOString()} is between 7 AM and 5 PM PT) — it belongs to a night that has already passed; tonight's own trigger will run` };
  }
  if (markerExists) return { run: false, day, reason: `the nightly audit for ${day} already ran (battr-logs/${MARKER_DIR}/${day}.json exists)` };
  return { run: true, day, reason: `first automated start for ${day}` };
}

function setOutput(name, value) {
  const line = `${name}=${value}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, line);
  else process.stdout.write(line);
}

function cli() {
  const here = dirname(fileURLToPath(import.meta.url));
  const logDir = process.env.BATTR_LOG_DIR || join(here, "..", "..", "battr-logs");
  const mode = process.argv[2];
  const event = process.env.GITHUB_EVENT_NAME || "";
  const trigger = process.env.BATTR_TRIGGER || "";
  const now = clockNow();

  if (mode === "check") {
    const day = nightlyDay(now);
    const decision = decideNightly({ event, trigger, now, markerExists: existsSync(markerPath(logDir, day)) });
    console.error(`Nightly guard: ${decision.run ? "RUN" : "SKIP"} — ${decision.reason}`);
    setOutput("run", decision.run ? "true" : "false");
    setOutput("audit_day", decision.day);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `**Nightly guard:** ${decision.run ? "running" : "skipped"} — ${decision.reason}\n`);
    }
    return;
  }

  if (mode === "mark") {
    const day = process.env.BATTR_AUDIT_DAY || nightlyDay(now);
    const path = markerPath(logDir, day);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify(
        {
          auditDay: day,
          completedAt: new Date().toISOString(),
          event,
          trigger: trigger || "manual",
          live: process.env.BATTR_LIVE === "true",
          githubRunId: process.env.GITHUB_RUN_ID || null,
        },
        null,
        2
      ) + "\n"
    );
    console.error(`Nightly guard: marked ${day} done → ${path}`);
    return;
  }

  console.error("usage: nightly-guard.mjs check|mark");
  process.exit(2);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) cli();
