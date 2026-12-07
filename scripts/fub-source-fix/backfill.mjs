#!/usr/bin/env node
/**
 * Scan the last N days of Follow Up Boss people and report which
 * TheRolandTeam.com leads would be switched to source YouTube.
 *
 * Dry-run by default. --apply writes (source YouTube + tag "Auto Source: YouTube"),
 * even when FUB_SOURCE_FIX_DRY_RUN still has the live webhook and cron in dry-run.
 * The service env does not write until you turn it off; this flag is the manual override.
 *
 *   npm run fub-source-fix:backfill -- --days 7
 *   npm run fub-source-fix:backfill -- --days 14 --apply
 *
 * Needs FUB_API_KEY. Uses FUB_X_SYSTEM / FUB_X_SYSTEM_KEY the same way the site does.
 * Prints person ids only — no names, emails, or page URLs.
 */
import { scanCreatedSince } from "../../src/lib/fubSourceFix/run.ts";

function arg(name) {
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")) return process.argv[i + 1];
  return undefined;
}

const apply = process.argv.includes("--apply");
const days = Number(arg("days") ?? "7");
const maxPages = Number(arg("max-pages") ?? "50");

if (!Number.isInteger(days) || days < 1 || days > 365) {
  console.error("fub-source-fix: --days must be an integer from 1 to 365");
  process.exit(1);
}
if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 200) {
  console.error("fub-source-fix: --max-pages must be an integer from 1 to 200");
  process.exit(1);
}

const apiKey = process.env.FUB_API_KEY?.trim();
if (!apiKey) {
  console.error("fub-source-fix: FUB_API_KEY is not set");
  process.exit(1);
}

if (apply) {
  console.log("fub-source-fix: APPLY writing source changes for this script only");
} else {
  console.log("fub-source-fix: dry-run (pass --apply to write)");
}

const sinceMs = Date.now() - days * 24 * 60 * 60 * 1000;
const summary = await scanCreatedSince(sinceMs, {
  apiKey,
  dry: !apply,
  maxPages,
});

console.log(JSON.stringify({ days, ...summary }, null, 2));
if (summary.errors > 0) process.exit(1);
