/**
 * Self-test for the re-value backfill's transient-vs-definitive decision (#213).
 *
 * The bug: a provider error / timeout / 429 rate-limit / missing key was collapsed
 * into "no value," so the backfill marked the home value-checked and started a
 * 90-day cooldown — on a transient outage, and (with no key) across the whole
 * backlog. The fix makes the provider layer signal those failures distinctly
 * (classifyProviderStatus → ProviderUnavailableError → reason "provider_unavailable"),
 * and the backfill ABORT without marking on them. These assert both halves.
 *
 * Run: npm run revalue:test
 */
import assert from "node:assert/strict";
import { classifyProviderStatus } from "@/lib/idx/publicRecords";
import { backfillAction } from "@/lib/homeowners/nvValue";

let passed = 0;
const ok = (name, cond) => {
  assert.ok(cond, name);
  passed++;
  console.log("  ✓", name);
};

// ---- classifyProviderStatus: only a clean no-record is cooldown-safe -------------
console.log("classifyProviderStatus — HTTP status → disposition:");
ok("404 (no record for this address) → no_data", classifyProviderStatus(404) === "no_data");
ok("400 (unparseable address, per-home)  → no_data", classifyProviderStatus(400) === "no_data");
ok("422 (request-specific 4xx)           → no_data", classifyProviderStatus(422) === "no_data");
ok("429 (rate limit)   → rate_limited (abort, no cooldown)", classifyProviderStatus(429) === "rate_limited");
ok("401 (bad/missing key) → auth (abort, no cooldown)", classifyProviderStatus(401) === "auth");
ok("403 (blocked key)     → auth (abort, no cooldown)", classifyProviderStatus(403) === "auth");
ok("500 (provider error)  → error (abort, no cooldown)", classifyProviderStatus(500) === "error");
ok("502 (provider error)  → error (abort, no cooldown)", classifyProviderStatus(502) === "error");

// ---- backfillAction: the backfill marks ONLY a definitive no-value ----------------
console.log("backfillAction — valueHome result → backfill handling:");
const est = { date: "2026-01-01", value: 500000 };
ok("valued            → value   (store it)", backfillAction({ estimate: est, reason: "resolved" }) === "value");
ok("not_in_mls        → cooldown (mark value_checked_at)", backfillAction({ estimate: null, reason: "not_in_mls" }) === "cooldown");
ok("insufficient_comps→ cooldown (mark value_checked_at)", backfillAction({ estimate: null, reason: "insufficient_comps" }) === "cooldown");
ok("provider_unavailable → abort (do NOT mark, stop the run)", backfillAction({ estimate: null, reason: "provider_unavailable" }) === "abort");
ok("out_of_state      → skip    (leave the row untouched)", backfillAction({ estimate: null, reason: "out_of_state" }) === "skip");

// The crux: a transient failure must NEVER be a cooldown.
ok("transient failure is never 'cooldown'", backfillAction({ estimate: null, reason: "provider_unavailable" }) !== "cooldown");

console.log(`\nrevalue selftest: ${passed} checks passed`);
