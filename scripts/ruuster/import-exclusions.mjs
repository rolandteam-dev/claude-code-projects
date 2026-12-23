#!/usr/bin/env node
/**
 * Idempotent import of AgentLoft / Ylopo exclusion emails into Postgres.
 *
 * Prints aggregate counts only. Never prints an email address.
 *
 *   npm run ruuster:import-exclusions -- /path/to/emails.txt --dry-run
 *   npm run ruuster:import-exclusions -- /path/to/emails.txt
 *
 * Needs DATABASE_URL (or POSTGRES_URL / POSTGRES_DATABASE_URL) unless --dry-run.
 * The file stays out of git. See docs/ruuster/exclusions.md.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseExclusionImport } from "../../src/lib/ruuster/exclusions.ts";

const USAGE = `Import Ruuster exclusion emails. Prints counts only.

  npm run ruuster:import-exclusions -- ./emails.txt --dry-run
  npm run ruuster:import-exclusions -- ./emails.txt

Needs DATABASE_URL unless --dry-run. Never prints addresses.`;

function databaseUrl(env) {
  return (env.DATABASE_URL || env.POSTGRES_URL || env.POSTGRES_DATABASE_URL || "").trim();
}

export async function runImport(argv, env, io) {
  const args = argv.filter((arg) => arg !== "--");
  const dryRun = args.includes("--dry-run") || args.includes("--dry");
  const file = args.find((arg, index) => index >= 2 && !arg.startsWith("--"));
  if (!file) {
    io.error(USAGE);
    return 2;
  }

  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    io.error("Could not read the exclusion file.");
    return 2;
  }

  const parsed = parseExclusionImport(text);
  if (dryRun) {
    io.log(
      JSON.stringify(
        {
          dryRun: true,
          lines: parsed.lines,
          parsed: parsed.parsed,
          skipped: parsed.skipped,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  if (!databaseUrl(env)) {
    io.error("DATABASE_URL is not set. Nothing was written.");
    return 2;
  }

  const { postgresRuusterStore, closePostgresRuusterStore } = await import("../../src/lib/ruuster/postgres.ts");
  try {
    const result = await postgresRuusterStore.upsertExclusions(parsed.emails, "import");
    io.log(
      JSON.stringify(
        {
          dryRun: false,
          lines: parsed.lines,
          parsed: parsed.parsed,
          skipped: parsed.skipped,
          inserted: result.inserted,
          alreadyPresent: result.alreadyPresent,
          total: result.total,
        },
        null,
        2,
      ),
    );
    return 0;
  } catch {
    io.error("Exclusion import failed. Nothing was printed from the file.");
    return 1;
  } finally {
    await closePostgresRuusterStore();
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runImport(process.argv, process.env, { log: console.log, error: console.error })
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      console.error("Exclusion import failed.");
      process.exitCode = 1;
    });
}
