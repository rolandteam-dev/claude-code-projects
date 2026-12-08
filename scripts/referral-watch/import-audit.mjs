#!/usr/bin/env node
/**
 * Idempotent import of the former-agent production audit CSV.
 *
 *   npm run referral-watch:import -- path/to/audit-results.csv --dry-run
 *   npm run referral-watch:import -- path/to/audit-results.csv
 *
 * Imports STRONG rows flagged Review as open, and three named streets
 * (128 Pollentia Ave, 6117 Musas Garden St, 4121 Story Rock St) as paid.
 * Everything else is skipped. Re-running updates the same dedupe key.
 * Paid and dismissed rows are not reopened.
 *
 * The CSV is a production audit. Do not commit it — this repo is public.
 */
import fs from "node:fs";
import { parseCsv } from "../../src/lib/distress/parse.ts";
import { alertDedupeKey, applyUpsert, classifyAuditRow, parseAlertInput } from "../../src/lib/referralWatch/model.ts";
import { getAlertByKey, referralStoreConfigured, saveAlert } from "../../src/lib/referralWatch/store.ts";

const args = process.argv.slice(2).filter((arg) => arg !== "--");
const dry = args.includes("--dry-run") || args.includes("--dry");
const file = args.find((arg) => !arg.startsWith("--"));

if (!file) {
  console.error("Usage: npm run referral-watch:import -- <audit.csv> [--dry-run]");
  process.exit(1);
}

const text = fs.readFileSync(file, "utf8");
const rows = parseCsv(text);
const headers = rows[0] || [];
const index = new Map(headers.map((header, i) => [header.trim(), i]));
const cell = (row, name) => (index.has(name) ? row[index.get(name)] ?? "" : "");

const counts = { open: 0, paid: 0, skipped: 0 };
const pending = [];

for (const row of rows.slice(1)) {
  if (row.every((value) => !String(value).trim())) continue;
  const decision = classifyAuditRow({
    address: cell(row, "address"),
    confidence: cell(row, "confidence"),
    reviewFlag: cell(row, "review_flag"),
  });
  if (decision.action === "skip") {
    counts.skipped += 1;
    continue;
  }
  counts[decision.status] += 1;
  pending.push(
    parseAlertInput({
      agentName: cell(row, "agent"),
      address: cell(row, "address"),
      city: cell(row, "city"),
      zip: cell(row, "zip"),
      mlsId: cell(row, "mls_id"),
      side: cell(row, "side"),
      closeDate: cell(row, "close_date"),
      clientName: cell(row, "client_name") || cell(row, "buyer_on_title"),
      fubPersonId: cell(row, "fub_id"),
      fubName: cell(row, "fub_name"),
      fubSource: cell(row, "fub_source"),
      confidence: cell(row, "confidence"),
      evidence: cell(row, "evidence_summary"),
      notes: cell(row, "notes"),
      status: decision.status,
    }),
  );
}

console.log(
  JSON.stringify(
    {
      file,
      dryRun: dry,
      filter:
        "open = confidence starts with STRONG and review_flag is Review; paid = 128 Pollentia, 6117 Musas Garden, or 4121 Story Rock; everything else skipped",
      ...counts,
      upserts: pending.length,
    },
    null,
    2,
  ),
);

if (dry) process.exit(0);
if (!referralStoreConfigured()) {
  console.error("No DATABASE_URL / POSTGRES_URL — nothing was written.");
  process.exit(1);
}

const now = new Date().toISOString();
for (const input of pending) {
  const key = alertDedupeKey(input);
  const prior = await getAlertByKey(key);
  await saveAlert(applyUpsert(prior, input, now));
}

console.log(`upserted ${pending.length}`);
