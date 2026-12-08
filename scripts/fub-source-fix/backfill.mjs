#!/usr/bin/env node
/**
 * Scan the last N days of Follow Up Boss people and report which
 * TheRolandTeam.com leads would get the tag "Switch Source to YouTube".
 * Follow Up Boss ignores source on PUT, so the tag is a to-do for a teammate
 * who changes the source by hand and then removes it.
 *
 * Dry-run by default. --apply writes the tag (mergeTags) and the Follow Up task,
 * even when FUB_SOURCE_FIX_DRY_RUN still has the live webhook and cron in dry-run.
 * Calls are paced (BACKFILL_PACE_MS) and a 429 waits for Retry-After, then backs off.
 *
 *   npm run fub-source-fix:backfill -- --days 7
 *   npm run fub-source-fix:backfill -- --days 14 --apply
 *   npm run fub-source-fix:backfill -- --ensure-task 101921
 *   npm run fub-source-fix:backfill -- --ensure-task 101921 --apply
 *
 * --ensure-task does not scan and does not add the tag. It creates the Follow
 * Up for person ids that already have the tag and do not already have an open
 * task with the exact name. 101921 is the one-off that was tagged before tasks
 * existed. Dry-run unless --apply.
 *
 * Needs FUB_API_KEY. Uses FUB_X_SYSTEM / FUB_X_SYSTEM_KEY the same way the site does.
 * Prints person ids only — no names, emails, or page URLs.
 */
import { BACKFILL_PACE_MS, ensureSourceFixTask, scanCreatedSince } from "../../src/lib/fubSourceFix/run.ts";

function arg(name) {
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")) return process.argv[i + 1];
  return undefined;
}

const apply = process.argv.includes("--apply");
const ensureTask = arg("ensure-task");
const days = Number(arg("days") ?? "7");
const maxPages = Number(arg("max-pages") ?? "50");

const apiKey = process.env.FUB_API_KEY?.trim();
if (!apiKey) {
  console.error("fub-source-fix: FUB_API_KEY is not set");
  process.exit(1);
}

if (ensureTask) {
  const ids = ensureTask.split(",").map((id) => id.trim()).filter(Boolean);
  if (!ids.length || ids.some((id) => !/^\d+$/.test(id))) {
    console.error("fub-source-fix: --ensure-task needs numeric person ids");
    process.exit(1);
  }
  if (apply) console.log("fub-source-fix: APPLY creating missing tasks for this script only");
  else console.log("fub-source-fix: dry-run (pass --apply to create tasks)");
  const results = [];
  for (const id of ids) {
    results.push(
      await ensureSourceFixTask(id, {
        apiKey,
        dry: !apply,
        paceMs: BACKFILL_PACE_MS,
      }),
    );
  }
  console.log(JSON.stringify({ ensureTask: results }, null, 2));
  if (results.some((r) => r.task === "error")) process.exit(1);
  process.exit(0);
}

if (!Number.isInteger(days) || days < 1 || days > 365) {
  console.error("fub-source-fix: --days must be an integer from 1 to 365");
  process.exit(1);
}
if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 200) {
  console.error("fub-source-fix: --max-pages must be an integer from 1 to 200");
  process.exit(1);
}

if (apply) {
  console.log("fub-source-fix: APPLY tagging matches for this script only");
} else {
  console.log("fub-source-fix: dry-run (pass --apply to tag)");
}

const sinceMs = Date.now() - days * 24 * 60 * 60 * 1000;
const summary = await scanCreatedSince(sinceMs, {
  apiKey,
  dry: !apply,
  maxPages,
  paceMs: BACKFILL_PACE_MS,
});

console.log(JSON.stringify({ days, ...summary }, null, 2));
if (summary.errors > 0) process.exit(1);
