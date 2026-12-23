#!/usr/bin/env node
/**
 * Read-only count of buyer contacts in Follow Up Boss.
 *
 * Prints aggregate counts only. It cannot write: the only client it constructs
 * is the GET client, and a live read stays off unless RUUSTER_COUNT_ALLOW_LIVE
 * is exactly "true".
 *
 *   npm run ruuster:count -- --fixture ./people.json
 *   RUUSTER_COUNT_ALLOW_LIVE=true RUUSTER_EXCLUSION_FILE=/path/to/emails.txt npm run ruuster:count -- --live
 *
 * Exclusions come from Postgres, RUUSTER_EXCLUSION_EMAILS, or
 * RUUSTER_EXCLUSION_FILE. One address per line. Do not commit the file.
 * See docs/ruuster/buyer-count.md.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { summarizeBuyerCensus, personFromFub } from "../../src/lib/engine/census.ts";
import { buyerTagRule } from "../../src/lib/engine/eligibility.ts";
import { createFubReadClient, resolveReadUrl } from "../../src/lib/engine/fubRead.ts";
import { loadCombinedExclusions, SuppressionList } from "../../src/lib/engine/suppression.ts";

const USAGE = `Read-only buyer count. Prints counts only.

  npm run ruuster:count -- --fixture ./people.json
  RUUSTER_COUNT_ALLOW_LIVE=true npm run ruuster:count -- --live

Set DATABASE_URL, RUUSTER_EXCLUSION_EMAILS, or RUUSTER_EXCLUSION_FILE first.
A live read also needs FUB_API_KEY. This command never writes.`;

export function liveCountAllowed(env = process.env) {
  return env.RUUSTER_COUNT_ALLOW_LIVE === "true";
}

function flagValue(argv, name) {
  const index = argv.indexOf(name);
  if (index === -1) return "";
  return argv[index + 1] ?? "";
}

/**
 * Page a read client. `next` links that leave the Follow Up Boss host are
 * refused by the read client before any further call.
 */
export async function readPeople(client, opts = {}) {
  const maxPages = opts.maxPages ?? 2000;
  const people = [];
  let path = opts.firstPath ?? "/v1/people?limit=100&fields=emails,tags,stage,source";
  const seen = new Set();
  let truncated = false;
  let droppedFields = false;

  for (let page = 0; page < maxPages; page++) {
    if (seen.has(path)) break;
    seen.add(path);
    resolveReadUrl("https://api.followupboss.com", path);
    const res = await client.getJson(path);
    // Some accounts reject a short field list. One retry without it is still a GET.
    if (!res.ok && people.length === 0 && !droppedFields && res.reason === "fub_400" && path.includes("fields=")) {
      droppedFields = true;
      seen.delete(path);
      path = "/v1/people?limit=100";
      continue;
    }
    if (!res.ok) throw new Error(`Follow Up Boss read failed (${res.reason})`);
    const body = res.body && typeof res.body === "object" ? res.body : {};
    const batch = Array.isArray(body.people) ? body.people : [];
    for (const raw of batch) people.push(personFromFub(raw));
    const next =
      body._metadata && typeof body._metadata === "object" && typeof body._metadata.next === "string"
        ? body._metadata.next
        : "";
    if (!next) return { people, truncated };
    if (page === maxPages - 1) {
      truncated = true;
      break;
    }
    path = next;
  }
  return { people, truncated };
}

export async function runCount(argv, env, io) {
  const fixture = flagValue(argv, "--fixture");
  const live = argv.includes("--live");
  if (!fixture && !live) {
    io.error(USAGE);
    return 2;
  }
  if (fixture && live) {
    io.error("Pass either --fixture or --live, not both.");
    return 2;
  }

  const dbUrl = (env.DATABASE_URL || env.POSTGRES_URL || env.POSTGRES_DATABASE_URL || "").trim();
  let closeStore = async () => {};
  const exclusions = await loadCombinedExclusions({
    env,
    listStoreEmails: dbUrl
      ? async () => {
          const { postgresRuusterStore, closePostgresRuusterStore } = await import("../../src/lib/ruuster/postgres.ts");
          closeStore = closePostgresRuusterStore;
          return postgresRuusterStore.listExclusionEmails();
        }
      : undefined,
  });
  try {
    if (exclusions.error || !exclusions.configured) {
      io.error(
        exclusions.error ||
          "Set DATABASE_URL, RUUSTER_EXCLUSION_EMAILS, or RUUSTER_EXCLUSION_FILE before counting. Nothing was read from Follow Up Boss.",
      );
      return 2;
    }

    let people;
    let truncated = false;
    if (fixture) {
      let raw;
      try {
        raw = JSON.parse(readFileSync(fixture, "utf8"));
      } catch {
        io.error("Could not read the fixture JSON.");
        return 2;
      }
      if (!Array.isArray(raw)) {
        io.error("The fixture must be a JSON array.");
        return 2;
      }
      people = raw.map(personFromFub);
    } else if (!liveCountAllowed(env)) {
      io.error("Refusing a live read. Set RUUSTER_COUNT_ALLOW_LIVE=true and pass --live.");
      return 2;
    } else {
      const apiKey = (env.FUB_API_KEY ?? "").trim();
      if (!apiKey) {
        io.error("FUB_API_KEY is not set.");
        return 2;
      }
      // Live reads start here, and only through the GET client.
      const client = createFubReadClient({ apiKey, env });
      const page = await readPeople(client);
      people = page.people;
      truncated = page.truncated;
    }

    const rule = buyerTagRule(env);
    const report = summarizeBuyerCensus(people, {
      suppression: new SuppressionList(),
      excluded: exclusions.emails,
      env,
    });
    io.log(
      JSON.stringify(
        {
          scanned: report.scanned,
          buyers: report.buyers,
          eligible: report.eligible,
          ineligible: report.ineligible,
          byStage: report.byStage,
          bySource: report.bySource,
          exclusionList: exclusions.emails.size,
          buyerRule: rule.mode === "all-non-seller" ? "*" : rule.tags.join(", "),
          truncated,
          warning: exclusions.populated
            ? undefined
            : "exclusion list is empty — sends stay off until it has at least one address",
        },
        null,
        2,
      ),
    );
    return 0;
  } finally {
    await closeStore();
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runCount(process.argv, process.env, { log: console.log, error: console.error })
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      const message = error instanceof Error ? error.message : "count failed";
      console.error(message);
      process.exitCode = 1;
    });
}
