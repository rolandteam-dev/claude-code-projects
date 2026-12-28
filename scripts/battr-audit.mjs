#!/usr/bin/env node
/**
 * Roland Team — internal Battr: daily lead-neglect audit for Follow Up Boss.
 *
 * Mirrors the Battr (Sisu) product the team currently pays for: audit the
 * database daily, leave a nudge note on leads the assigned agent has gone quiet
 * on ("At Risk"), and sweep leads to a pond once they cross the neglect line.
 *
 * Usage:
 *   FUB_API_KEY=... node scripts/battr-audit.mjs --dry          # report only, writes nothing
 *   FUB_API_KEY=... BATTR_LIVE=true node scripts/battr-audit.mjs
 *
 * Flags:
 *   --dry                 force a read-only run (default unless BATTR_LIVE=true)
 *   --stage=at-risk|neglected|both   which rules to act on (default: both)
 *   --max-sweeps=N        override the per-run sweep cap
 *   --smart-list=N        audit a specific FUB smart list (Battr's audit list)
 *   --only=<fub id>       single-lead live test: act on that one lead only (nudge), skip
 *                         the agent emails and the nightly comparison row
 *   --undo=<run-id>       put every lead swept or nudged in that run back where it was
 *
 * Tune behavior in scripts/battr/rules.mjs — not here.
 */
import { writeFileSync, mkdirSync, readFileSync, appendFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { FubClient } from "./battr/fub.mjs";
import { rules } from "./battr/rules.mjs";
import { DAY_MS, ptDate, buildTouchIndex, classifySimple, runCombinedList, isExemptAgent, lower, hasAny, runReportOnlyLists, foldTouches } from "./battr/classify.mjs";
import { normalizeContact } from "./battr/contact.mjs";
import { resolvePausedOwners } from "./battr/paused.mjs";
import { pondForSweep, matchPond } from "./battr/ponds.mjs";
import { foldEmailTouches, describeEmailOrigin } from "./battr/communication.mjs";
import { confirmUnansweredInbound } from "./battr/unanswered.mjs";
import { isDayAllowed, auditDate, auditInstant } from "./battr/schedule.mjs";

/**
 * The evening this run belongs to. GitHub starts the 7 PM schedule 5-6 hours
 * late, so the wall clock says tomorrow; see schedule.mjs. Every date the run
 * reports or stamps, and every day filter it checks, reads this — never
 * `new Date()`. Elapsed-time math ("days since last touch") still uses the
 * real clock.
 */
const AUDIT_DAY = auditDate();

/**
 * The instant every threshold is judged at: 7 PM PT on the run's evening, as
 * Battr does, rather than the 1 AM GitHub actually starts at. See schedule.mjs.
 */
const AUDIT_NOW = auditInstant().getTime();
import { lists, reportOnlyLists, longestCommWindowDays, BLANK_TIMEFRAME_LIST_IDS, isBlankTimeframeOnlyRecord, BATTR_PARITY, combinedWithMembers, listById } from "./battr/lists.mjs";
import { loadCommitments, commitmentHold } from "./battr/commitments.mjs";
import {
  liveStageActionsOn,
  liveStageStartOn,
  extraMemberIds,
  classifyLiveStages,
  planLiveNudges,
  escalates,
  buildEscalationDigest,
  escalationSubject,
  renderEscalationText,
  renderEscalationHtml,
  renderLiveStageSection,
  renderCommitmentSection,
} from "./battr/live-stages.mjs";
import { planCaps, renderCapList, isSoiAgent, prioritizeSoiSweepsOn, orderForCaps, sweepSlotDecision } from "./battr/caps.mjs";
import { classifySoiCompanyLeads, renderSoiSweepSection, soiCleanupOn } from "./battr/soi-rules.mjs";
import { isDncSweepExempt, hasDncTag, warningGraceHold } from "./battr/sweep-gates.mjs";
import { renderParitySections, overdueDays } from "./battr/parity.mjs";
import { bucketName, isSourceAudited } from "./battr/sources.mjs";
import { needsRules, unseenCount, OBSERVED_DATE } from "./battr/observed.mjs";
import {
  loadOwnership,
  saveOwnership,
  appendAtBats,
  loadAtBats,
  detectAtBats,
  summarizeAgents,
  DEFAULT_CONVERTED_STAGES,
} from "./battr/atbats.mjs";
import { buildAgentDigests, deliverDigests, renderAtBatsSection } from "./battr/alerts.mjs";
import { sendMail, mailConfigured } from "./battr/email.mjs";
import {
  atRiskRows,
  neglectedRows,
  renderAtRiskEmail,
  renderNeglectedEmail,
  exclusionCounts,
} from "./battr/battr-emails.mjs";
import { appendComparisons, readComparisons, drift } from "./battr/compare.mjs";
import { explainAtRisk, renderGapSection } from "./battr/gap.mjs";
import { STAGE_STATE_FILE, loadStageState, saveStageState, applyStageChanges } from "./battr/stages.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/**
 * Overridable so the self-test can point a run at a scratch directory.
 *
 * It used to be a constant, and the e2e test cleaned up afterwards by removing
 * `battr-logs` wholesale — which deletes the committed audit trail and, worse,
 * `state/ownership.csv`. Losing that snapshot is not a tidy-up: the next run
 * then sees no baseline, and before the cold-start guard that meant minting a
 * brand_new_lead for all fifty-odd thousand contacts. Running the tests must
 * not be able to do that.
 */
const LOG_DIR = process.env.BATTR_LOG_DIR || join(ROOT, "battr-logs");
/** The running record of our numbers against Battr's. See compare.mjs. */
const COMPARISON_PATH = join(LOG_DIR, "comparison.csv");

// ---------------------------------------------------------------------- args

function parseArgs(argv) {
  const a = { stage: "both" };
  for (const arg of argv) {
    if (arg === "--dry") a.dry = true;
    else if (arg.startsWith("--stage=")) a.stage = arg.slice(8);
    else if (arg.startsWith("--max-sweeps=")) a.maxSweeps = Number(arg.slice(13));
    else if (arg.startsWith("--smart-list=")) a.smartListId = arg.slice(13);
    else if (arg.startsWith("--undo=")) a.undo = arg.slice(7);
    else if (arg.startsWith("--only=")) a.only = Number(arg.slice(7)) || null;
  }
  return a;
}

// ---------------------------------------------------------------- custom fields

const FIELD_LABELS = {
  atRiskSince: "Battr At Risk Since",
  lastNudged: "Battr Last Nudged",
  lastSwept: "Battr Last Swept",
  lastTouch: "Battr Last Touch",
};

/**
 * Resolve our state fields to FUB's API field names, creating any that are
 * missing. If the account can't create custom fields, we degrade to notes and
 * tags rather than failing the run.
 */
async function resolveCustomFields(fub, log) {
  const map = {};
  let existing = [];
  try {
    existing = await fub.customFields();
  } catch (err) {
    log(`  custom fields unavailable (${err.message}) — falling back to notes/tags only`);
    return map;
  }

  for (const [key, label] of Object.entries(FIELD_LABELS)) {
    const match = existing.find((f) => lower(f.label) === lower(label) || lower(f.name) === lower(label));
    if (match?.name) {
      map[key] = match.name;
      continue;
    }
    try {
      const created = await fub.request("POST", "/customFields", { body: { label, type: "date" } });
      if (created?.name) map[key] = created.name;
      else if (created?.dry) log(`  [dry] would create custom field "${label}"`);
    } catch (err) {
      log(`  could not create custom field "${label}": ${err.message}`);
    }
  }
  return map;
}

// ---------------------------------------------------------------------- report

function buildReport({ runId, dry, population, results, actions, ponds, agentStats = [], alerts = { delivered: [], failed: [] }, unanswered = [], reportLists = [], touchIncomplete = [], unenforceable = [], comparisonDrift = [], gap = null, stageTracking = null, passedOver = { beforeList: 0, pausedAgents: 0, pausedLeads: 0 }, emailBackfill = null, forcedDry = false }) {
  const byAgent = new Map();
  for (const r of results) {
    if (r.status === "excluded" || !r.owner) continue;
    const row = byAgent.get(r.owner) ?? { agent: r.owner, assigned: 0, compliant: 0, atRisk: 0, neglected: 0, swept: 0 };
    row.assigned++;
    if (r.status === "compliant") row.compliant++;
    if (r.status === "at_risk") row.atRisk++;
    if (r.status === "neglected") row.neglected++;
    byAgent.set(r.owner, row);
  }
  for (const s of actions.swept) {
    const row = byAgent.get(s.previousOwner);
    if (row) row.swept++;
  }

  // Worst first — this is the ordering that makes the report worth opening.
  const scoreboard = [...byAgent.values()].sort(
    (a, b) => b.neglected + b.atRisk - (a.neglected + a.atRisk) || b.assigned - a.assigned
  );

  const lines = [];
  lines.push(`# Battr audit — ${ptDate(AUDIT_DAY)}${dry ? " (DRY RUN — nothing was written)" : ""}`);
  lines.push("");
  // "53786 leads audited" was the raw database pull, not the audit list. The
  // audited population is what the combined list actually holds — Battr's
  // equivalent number is 866 — and conflating the two makes every rate in this
  // report look sixty times better than it is.
  const audited = results.filter((r) => r.status !== "excluded").length;
  // In list mode every member list carries its own pair of thresholds, so the
  // single global pair is not what judged anybody — printing it here read as
  // "this run used 7/14" when Hot Leads used 2/4 and Quarterly Nurture 93/96.
  const thresholdNote =
    rules.mode === "lists"
      ? "thresholds: per list (2/4 Hot … 93/96 Quarterly)"
      : `thresholds: at risk ${rules.atRiskDays}d, neglected ${rules.neglectedDays}d`;
  lines.push(
    `Run \`${runId}\` · **${audited} leads audited** of ${population} pulled from Follow Up Boss · ${thresholdNote}`
  );
  // Follow Up Boss serves neither texts nor emails in bulk. That is no longer a reason
  // to distrust the night: every candidate lead is checked person by person (pass 2),
  // and a lead that cannot be checked is held and listed. Only a SYSTEMIC failure of
  // that check — or no check at all — keeps the red banner.
  const systemicGaps = touchIncomplete.filter((g) => g.systemic);
  const verifiedPerPerson = emailBackfill?.complete === true && systemicGaps.length === 0;
  if (touchIncomplete.length && verifiedPerPerson) {
    const held = results.filter((r) => r.status === "unverified").length;
    lines.push("");
    lines.push(
      `> ℹ Follow Up Boss will not serve ${touchIncomplete.map((g) => `**${g.channel}**`).join(" or ")} in bulk, so every lead the bulk data called at risk ` +
        `was checked **person by person** (texts, emails and calls) before it was counted. ` +
        `${held ? `**${held} lead(s) could not be checked and are held, not acted on** — they are listed below.` : "Every one of them was checked."}`
    );
    lines.push("");
  } else if (touchIncomplete.length) {
    lines.push("");
    lines.push("> ## ⚠ THIS AUDIT IS NOT COMPLETE — DO NOT ACT ON THE NEGLECTED COUNTS");
    lines.push(">");
    for (const gap of touchIncomplete) {
      lines.push(
        gap.systemic
          ? `> **${gap.channel}** — ${gap.reason}`
          : `> Follow Up Boss would not serve **${gap.channel}** in bulk: \`${gap.reason}\``
      );
    }
    lines.push(">");
    lines.push(
      "> Every lead below is judged on the channels that *could* be read. A lead an agent has only " +
        "ever texted therefore reads as never contacted. **Sweeps are disabled for this run** — the " +
        "engine will not take a lead off an agent on evidence it knows is partial."
    );
    lines.push("");
  }

  // An exclusion that cannot fire is more dangerous than one that is absent.
  // Absent, nobody relies on it. Present-but-inert, someone puts an agent in
  // the group, reasonably expects their leads to stop being swept, and nothing
  // anywhere says otherwise — their leads get swept anyway. This used to be a
  // stderr line in a CI log nobody opens; it belongs above the counts, in the
  // report the decision gets made from.
  if (unenforceable.length) {
    lines.push("");
    lines.push("> ## ⚠ AN EXCLUSION IN THIS CONFIG PROTECTS NOBODY");
    lines.push(">");
    for (const gap of unenforceable) {
      lines.push(`> **${gap.rule}** — ${gap.why}`);
    }
    lines.push(">");
    lines.push(
      `> The exemption that DOES work is \`rules.exemptAgents\`, matched on the assigned agent's name. ` +
        `Currently: ${rules.exemptAgents.length ? rules.exemptAgents.join(", ") : "(nobody)"}. ` +
        `Putting an agent in a Follow Up Boss group or team will not protect their leads.`
    );
    lines.push("");
  }

  lines.push("");
  // Dry-run / parity: what Mike reads first — mode, our count beside Battr's, the
  // would-be nudges and sweeps, the unverified leads, and every flagged lead's rule.
  lines.push(
    ...renderParitySections({
      results,
      actions,
      dry,
      forcedDry,
      profile: rules.profile,
      rules,
      battrAtRisk: gap?.battrAtRisk ?? null,
      battrDate: gap?.battrDate ?? null,
      auditDay: AUDIT_DAY,
    })
  );

  lines.push("## Summary");
  lines.push("");
  lines.push(
    `- At Risk: **${actions.atRisk.length}** (${actions.nudged.length} new notes, ${actions.alreadyFlagged.length} already flagged)`
  );
  lines.push(
    `- Neglected: **${actions.neglected.length}** (${actions.swept.length} swept, ${actions.heldBack.length} held back)`
  );
  // Both halves, because they moved between each other once already and the
  // total is the only thing that stayed honest through it.
  const excludedAfterList = results.filter((r) => r.status === "excluded").length;
  lines.push(
    `- Excluded: **${excludedAfterList + passedOver.beforeList}** ` +
      `(${passedOver.beforeList} never entered the audit list, ${excludedAfterList} removed after it)`
  );
  if (stageTracking) {
    // Reported because it is the only way Battr's "stage advanced counts as work"
    // reaches this engine, and a silent no-op here is the fault this project has
    // had four times already.
    lines.push(
      stageTracking.baseline
        ? `- Stage changes: baseline recorded for **${stageTracking.tracked}** leads tonight — changes are counted from the next run`
        : `- Stage changes counted as work: **${stageTracking.moved}** since the last run, **${stageTracking.recorded}** lead(s) carry one` +
            (stageTracking.since ? ` (tracking since ${stageTracking.since})` : "")
    );
  }
  if (rules.fubEmailActivityCountsAsTouch) {
    // Reported so a silent no-op cannot hide: how many leads this is what saves.
    const saved = results.filter((r) => r.status !== "excluded" && r.contact?.touch_via === "fub email").length;
    lines.push(`- Follow Up Boss last-email dates counted as work: **${saved}** audited lead(s) have one as their latest touch (\`lastSentEmail\`, \`lastEmail\`)`);
  }
  if (rules.ylopoReactivatedInboxCountsAsTouch) {
    // Mike's "match Battr" rule. The standing self-check: a lead this saves that
    // ALSO carries Battr's own stamp means Battr flags leads like it, so the
    // rule is wrong and must come out.
    // Only leads we call WORKED count: a lead whose latest touch is that message
    // but which is still at risk (the message is older than its window) was not
    // saved by it, and Battr stamping it contradicts nothing. 6 Oct, run 9gwg:
    // 2 such leads tripped this check as a false alarm.
    const saved = results.filter((r) => r.status === "compliant" && r.contact?.touch_via === "ylopo inbox");
    const stamped = saved.filter((r) => r.contact?._raw?.customBattrAtRiskSince).length;
    lines.push(
      `- Reactivated Ylopo leads (\`${rules.ylopoReactivatedTag}\`) counted as worked on their last inbox message, to match Battr: **${saved.length}** compliant lead(s) have it as their latest touch` +
        (stamped ? ` — ⚠ **${stamped}** of them carry Battr's own stamp, so Battr DOES flag leads like these; the rule is wrong` : " — none of them carry Battr's stamp, as expected")
    );
  }
  if (rules.zillowInboxCountsAsTouch) {
    // Texts to Zillow-connected leads leave no text row in FUB, only `lastSentInboxAppMessage` on the person.
    // Reported, so a silent no-op cannot hide: how many leads this is what saves.
    const saved = results.filter((r) => r.status === "compliant" && r.contact?.touch_via === "zillow inbox");
    lines.push(
      "- Zillow-connected leads (`" + rules.zillowConnectedTag + "`) counted as worked on their last Zillow message: **" +
        saved.length +
        "** compliant lead(s) have it as their latest touch (FUB keeps no text row for these, only `lastSentInboxAppMessage`; a reply to a brand-new inquiry in its first " +
        rules.zillowInboxIgnoreFirstHours +
        "h does not count)"
    );
  }
  if (emailBackfill && emailBackfill.manual !== undefined) {
    // Reported, not logged. The point of this pass is to learn which field
    // Follow Up Boss uses to mark an email as machine-sent, and the answer
    // going to stderr is the fourth time on this project a load-bearing number
    // has gone somewhere nobody reads.
    const { manual, automated, unknown, origin } = emailBackfill;
    lines.push(
      `- Email counted as work: **${manual} manual**, ${automated} automated (ignored), ${unknown} undetermined` +
        (emailBackfill.rows !== undefined ? ` — of ${emailBackfill.rows} row(s) read, ${emailBackfill.skipped ?? 0} unusable` : "")
    );
    const fields = Object.keys(origin?.fields ?? {});
    lines.push(
      `  - origin fields present on the sample: ${fields.length ? `\`${fields.join("`, `")}\`` : "**none — FUB marks these rows no way we can read**"}`
    );
    if (emailBackfill.before && emailBackfill.after) {
      const { before, after } = emailBackfill;
      lines.push(
        `  - it moved at risk ${before.atRisk} → ${after.atRisk} and neglected ${before.neglected} → ${after.neglected}`
      );
    }
    if (unknown) {
      lines.push(
        `  - ${unknown} email(s) could not be classified, so sweeps are held. Counting them would let one batch ` +
          `send mark a lead as worked; ignoring them would sweep a lead an agent wrote to by hand.`
      );
    }
  }

  if (passedOver.pausedAgents) {
    // Reported, not logged. The last two times a number like this went to
    // stderr only, it took days to notice it was wrong.
    lines.push(
      `- Paused agents: **${passedOver.pausedAgents}** on \`${rules.excludeOwnerTeamNames.join(", ")}\`` +
        `${passedOver.pausedNames?.length ? ` (${passedOver.pausedNames.join(", ")})` : ""}, ` +
        `holding ${passedOver.pausedLeads} lead(s) back from nudges and sweeps`
    );
  }

  // A bound cap means the run did NOT do what the rules say it should — it did
  // less, deliberately. That is the brake working, but it has to be visible:
  // Battr processed 45 neglected on Tuesday 8 Sep against 7 on Wednesday 2 Sep,
  // because sweeps run Tue–Fri and Tuesday clears three days of backlog. A cap
  // of 30 clips a Tuesday and nothing else, so the day it binds is exactly the
  // day someone should be told rather than left to infer it from a long list.
  const cappedOut = actions.heldBack.filter((h) => /sweep cap/.test(h.holdReason ?? "")).length;
  if (cappedOut) {
    lines.push(
      `- ⚠ **The per-run sweep cap held back ${cappedOut} lead${cappedOut === 1 ? "" : "s"}.** ` +
        `They are still neglected and will be reconsidered on the next eligible run. ` +
        `Battr's own Tuesday volume has reached 45, so a cap of ${rules.maxSweepsPerRun} binds on Tuesdays by design — ` +
        `raise it in rules.mjs only deliberately.`
    );
  }
  for (const s of actions.skipped ?? []) {
    lines.push(`- **${s.count} ${s.what} skipped today** — ${s.reason}`);
  }
  lines.push("");

  if (gap) lines.push(...renderGapSection(gap, { battrAtRisk: gap.battrAtRisk, battrDate: gap.battrDate }));

  lines.push("## Agent scoreboard (worst first)");
  lines.push("");
  lines.push("| Agent | Assigned | At risk | Neglected | Swept today |");
  lines.push("| --- | ---: | ---: | ---: | ---: |");
  for (const row of scoreboard) {
    lines.push(`| ${row.agent} | ${row.assigned} | ${row.atRisk} | ${row.neglected} | ${row.swept} |`);
  }
  lines.push("");

  if (actions.swept.length) {
    lines.push(`## Swept to pond (${actions.swept.length})`);
    lines.push("");
    lines.push("| Lead | From | To | Days quiet | Source |");
    lines.push("| --- | --- | --- | ---: | --- |");
    for (const s of actions.swept) {
      lines.push(`| ${s.name} | ${s.previousOwner} | ${s.pondName} | ${s.daysSinceTouch} | ${s.source || "—"} |`);
    }
    lines.push("");
  }

  if (actions.heldBack.length) {
    lines.push(`## Neglected but not swept (${actions.heldBack.length})`);
    lines.push("");
    for (const h of actions.heldBack) lines.push(`- ${h.name} (${h.owner}) — ${h.holdReason}`);
    lines.push("");
  }

  // Inbound resets the clock, so a lead who called in and was never called back
  // reads as compliant everywhere else in this report. That case is the most
  // expensive kind of neglect there is, so it gets its own section rather than
  // disappearing into the rule that spared it.
  if (unanswered.length) {
    lines.push(`## Inbound, never answered (${unanswered.length})`);
    lines.push("");
    lines.push("These leads called, texted or emailed us and nobody has called, texted or sent a hand-written email back since (checked lead by lead).");
    lines.push("They are not swept for it — an inbound contact counts as a touch — but this is the list to work.");
    lines.push("");
    lines.push("| Lead | Owner | Days since they reached out | Source |");
    lines.push("| --- | --- | ---: | --- |");
    for (const u of unanswered.slice(0, 50)) {
      lines.push(`| ${u.name} | ${u.owner || "unassigned"} | ${u.waitingDays} | ${u.source || "—"} |`);
    }
    if (unanswered.length > 50) lines.push(`| …and ${unanswered.length - 50} more | | | |`);
    lines.push("");
  }

  // DNC leads (rules.dncSweepsToPond, Mike 30 Nov 2026): still listed, now routed to Missed Opportunities.
  const dncRows = results.filter((r) => r.dncToPond || r.dncExempt);
  if (dncRows.length) {
    const cfg = rules.dncSweepExemption;
    if (rules.dncSweepsToPond && rules.dncSweepPond) {
      lines.push(`## DNC — swept to ${rules.dncSweepPond}, tags kept (${dncRows.length})`);
      lines.push("");
      lines.push(
        `These leads carry a Do Not Call tag (${cfg.tags.join(", ")}). ` +
          `They follow the same warning, grace, and nightly caps as every other neglected lead, ` +
          `but they are moved to the ${rules.dncSweepPond} pond (not Money Time or Shark Tank) so they are not called. ` +
          "Their DNC tags stay on the record."
      );
    } else {
      lines.push(`## DNC-exempt — one call a month, never swept (${dncRows.length})`);
      lines.push("");
      lines.push(
        `These leads carry a Do Not Call tag (${cfg.tags.join(", ")}) and have gone more than ${cfg.minDaysSinceTouch} days without an agent touch. ` +
          "They are still warned, and listed to their agent as at risk, but they are never moved to a pond. One call a month is the fallback."
      );
    }
    lines.push("");
    lines.push("| Lead | Owner | Status | Days quiet | DNC tag | Source |");
    lines.push("| --- | --- | --- | ---: | --- | --- |");
    const tagSet = new Set(cfg.tags.map(lower));
    for (const r of [...dncRows].sort((a, b) => (b.daysSinceTouch ?? 0) - (a.daysSinceTouch ?? 0)).slice(0, 100)) {
      const tag = (r.tags ?? []).filter((t) => tagSet.has(lower(t))).join(", ");
      lines.push(`| ${r.name} (#${r.id}) | ${r.owner || "unassigned"} | ${r.status === "neglected" ? "past the sweep line" : "at risk"} | ${r.daysSinceTouch ?? "?"} | ${tag} | ${r.source || "—"} |`);
    }
    if (dncRows.length > 100) lines.push(`| …and ${dncRows.length - 100} more | | | | | |`);
    lines.push("");
  }

  // Which sources drive the sweeps — this is what tells you whether a source
  // belongs in the audit at all, or in the excluded bucket.
  const bySource = new Map();
  for (const r of results) {
    if (r.status !== "at_risk" && r.status !== "neglected") continue;
    const key = r.source || "(no source)";
    const row = bySource.get(key) ?? { source: key, atRisk: 0, neglected: 0, bucket: bucketName(r.contact?.lead_bucket_id ?? null) };
    if (r.status === "at_risk") row.atRisk++;
    else row.neglected++;
    bySource.set(key, row);
  }
  const sourceRows = [...bySource.values()].sort((a, b) => b.neglected + b.atRisk - (a.neglected + a.atRisk));
  if (sourceRows.length) {
    lines.push("## By lead source");
    lines.push("");
    lines.push("| Source | Bucket | At risk | Neglected |");
    lines.push("| --- | --- | ---: | ---: |");
    for (const s of sourceRows) lines.push(`| ${s.source} | ${s.bucket} | ${s.atRisk} | ${s.neglected} |`);
    const unmapped = sourceRows.filter((s) => s.bucket === "Unmapped");
    if (unmapped.length) {
      lines.push("");
      lines.push(`> ${unmapped.length} of these sources are unmapped. Map them in \`scripts/battr/sources.mjs\` — run \`npm run battr:sources\` to list every source in the database.`);
    }
    lines.push("");
  }

  // Every list Battr runs, ours beside theirs. None of these act — they are here
  // so a rule we have modelled wrongly shows up as a number that disagrees,
  // rather than as silence.
  // The running record, as opposed to the frozen snapshot below. A rule that is
  // wrong today shows up in the snapshot; a rule that DRIFTS shows up here, and
  // only here — and only while the subscription that produces Battr's numbers
  // is still being paid for.
  if (comparisonDrift.length) {
    lines.push("## Side by side with Battr — the running record");
    lines.push("");
    lines.push("| List | Ours | Battr | Drift | Battr's row read |");
    lines.push("| --- | ---: | ---: | ---: | --- |");
    for (const d of comparisonDrift) {
      const sign = d.driftPct > 0 ? "+" : "";
      // A drift figure is only a disagreement when both sides are the same
      // night. Marked inline, not footnoted: the footnote was already there on
      // 20 Sep and the −7.8% was still read as the engine falling behind.
      const age = d.comparable ? d.battrDate : `${d.battrDate} ⚠ ${d.staleDays}d older`;
      const pct = d.comparable ? `${sign}${d.driftPct.toFixed(1)}%` : `(${sign}${d.driftPct.toFixed(1)}%)`;
      lines.push(`| ${d.listName} | ${d.ours} | ${d.battr} | ${pct} | ${age} |`);
    }
    lines.push("");

    const stale = comparisonDrift.filter((d) => !d.comparable);
    if (stale.length) {
      lines.push(
        `> **${stale.length} of ${comparisonDrift.length} rows compare against a Battr count from a different day**, ` +
          "shown in brackets. Battr's audit list moves on its own — it ran 880 on 15 Sep and 777 on 20 Sep — so a " +
          "drift figure spanning several days is measuring that movement, not a disagreement with us. " +
          "Transcribe the current night before trusting a bracketed number."
      );
      lines.push("");
    }

    lines.push(
      "Worst drift first. Battr's rows are typed in by hand from its Aida Audits screen, which has no " +
        "export — so a stale date in the last column means nobody has transcribed lately, not that Battr " +
        "stopped changing. `battr-logs/comparison.csv` is the file to add them to."
    );
    lines.push("");
  }

  if (reportLists.length) {
    lines.push("## Reconciliation — other lists Battr runs (reported, never actioned)");
    lines.push("");
    lines.push(`| List | Ours | Battr ${OBSERVED_DATE} | Ours: C / AR / N | Battr: C / AR / N |`);
    lines.push("| --- | ---: | ---: | --- | --- |");
    for (const r of reportLists) {
      const o = r.observed;
      const mine = `${r.compliant} / ${r.at_risk} / ${r.neglected}`;
      const theirs = o ? `${o.compliant} / ${o.at_risk} / ${o.neglected}` : "—";
      const flag = r.thresholdsInferred ? " ⚠︎" : "";
      lines.push(`| ${r.name}${flag} | ${r.total} | ${o?.total ?? "—"} | ${mine} | ${theirs} |`);
    }
    lines.push("");
    lines.push("⚠︎ = thresholds inferred from Battr's compliance split, not read off its rule screen. A wide miss on that row means the threshold is wrong, not the data.");
    lines.push("");

    const gaps = needsRules();
    if (gaps.length || unseenCount() > 0) {
      lines.push("**Still unmodelled:**");
      for (const g of gaps) lines.push(`- ${g.name} — ${g.total.toLocaleString()} records on ${OBSERVED_DATE}. ${g.note}`);
      if (unseenCount() > 0) {
        lines.push(`- ${unseenCount()} further scheduled audits ran that day and have not been captured.`);
      }
      lines.push("");
    }
  }

  lines.push(renderAtBatsSection(agentStats));

  if (alerts.delivered.length || alerts.failed.length) {
    // On a dry run nothing left the building. Saying "sent" here is how a
    // shadow report gets mistaken for a live one.
    const verb = dry ? "would send" : "sent";
    lines.push(`## Agent alerts (${alerts.delivered.length} ${verb}, ${alerts.failed.length} failed)`);
    lines.push("");
    for (const d of alerts.delivered) {
      const waiting = d.unanswered?.length ? `, ${d.unanswered.length} waiting on a call back` : "";
      lines.push(`- ${d.agent}: ${d.atRisk.length} at risk, ${d.neglected.length} way overdue${waiting} — ${d.via}`);
    }
    for (const f of alerts.failed) lines.push(`- ${f.agent}: FAILED — ${f.reason}`);
    lines.push("");
  }

  const pondNames = ponds.map((p) => p.name).join(", ");
  lines.push("---");
  lines.push(
    `Ponds available: ${pondNames || "none resolved"}. Undo this run: \`node scripts/battr-audit.mjs --undo=${runId}\``
  );

  return lines.join("\n");
}

/**
 * Deliver the report. Always writes the file and the CI job summary; email and
 * Slack are opt-in via env so the script has no hard dependency on either.
 */
async function deliverReport(markdown, { runId, dry, stageEmails = [] }) {
  mkdirSync(LOG_DIR, { recursive: true });
  const path = join(LOG_DIR, `${runId}-report.md`);
  writeFileSync(path, markdown);

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  }

  const subject = `Battr audit — ${ptDate(AUDIT_DAY)}${dry ? " (dry run)" : ""}`;

  if (mailConfigured() && process.env.BATTR_REPORT_TO) {
    // Battr's layout first — one message per stage, the ones Mike reads — then
    // the full diagnostic report. An empty stage sends nothing, as a quiet
    // night should.
    for (const message of stageEmails) {
      try {
        await sendMail({ to: process.env.BATTR_REPORT_TO, ...message });
      } catch (err) {
        // The subject carries a count, never a lead name, so it is safe to log.
        console.error(`  stage email failed (${message.subject}): ${err.message}`);
      }
    }
    try {
      await sendMail({ to: process.env.BATTR_REPORT_TO, subject, text: markdown });
    } catch (err) {
      // Never fatal: the report is already on disk and in the job summary, and
      // failing the run over a mail problem would hide a clean audit.
      console.error(`  report email failed: ${err.message}`);
    }
  } else if (process.env.BATTR_REPORT_TO && !mailConfigured()) {
    console.error("  report email skipped: BATTR_REPORT_TO is set but RESEND_API_KEY is not");
  }

  if (process.env.BATTR_WEBHOOK_URL) {
    try {
      await fetch(process.env.BATTR_WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: `*${subject}*\n\n${markdown}` }),
      });
    } catch (err) {
      console.error(`  webhook delivery failed: ${err.message}`);
    }
  }

  return path;
}

/**
 * The two Battr-layout emails for tonight: At Risk and Neglected.
 *
 * Reads only what the run already decided — who is at risk, who was nudged,
 * who was swept or held and why — and never re-decides it, so these cannot
 * drift from the report or from what was written to Follow Up Boss.
 */
function buildStageEmails({ runId, dry, results, actions, stage, nudgesRan, sweepsRan, stampOf }) {
  const audited = results.filter((r) => r.status !== "excluded").length;
  const excluded = exclusionCounts(results);
  const skipReason = (what) => actions.skipped.find((s) => s.what === what)?.reason ?? "";
  const repo = process.env.GITHUB_REPOSITORY;
  const reportUrl = repo
    ? `${process.env.GITHUB_SERVER_URL || "https://github.com"}/${repo}/blob/${process.env.GITHUB_REF_NAME || "main"}/battr-logs/${runId}-report.md`
    : "";
  const footer =
    `Run ${runId} — sent by The Roland Team's own lead audit, not by Battr.` +
    (reportUrl ? ` Full report: ${reportUrl}` : "");

  const messages = [];
  const nudgesHeld = !nudgesRan || !(stage === "both" || stage === "at-risk");
  if (actions.atRisk.length) {
    const rows = atRiskRows({ atRisk: actions.atRisk, nudged: actions.nudged, stampOf, dry, held: nudgesHeld });
    messages.push(
      renderAtRiskEmail({
        audited,
        rows,
        excluded,
        dry,
        heldReason: nudgesHeld ? skipReason("nudges") || "the at-risk stage was not selected for this run" : "",
        footer,
      })
    );
  }
  const sweepsHeld = !sweepsRan || !(stage === "both" || stage === "neglected");
  if (actions.neglected.length) {
    const rows = neglectedRows({
      neglected: actions.neglected,
      swept: actions.swept,
      heldBack: actions.heldBack,
      pondOf: (lead) => pondForSweep(lead, rules).pondName,
      stampOf,
      dry,
      held: sweepsHeld,
    });
    messages.push(
      renderNeglectedEmail({
        audited,
        rows,
        excluded,
        dry,
        heldReason: sweepsHeld ? skipReason("sweeps") || "the neglected stage was not selected for this run" : "",
        footer,
      })
    );
  }
  return messages;
}

// ------------------------------------------------------------------------ undo

/**
 * Put every lead swept in one run back where it was.
 *
 * This is the emergency brake, and it gets reached on the worst morning anyone
 * will have with this system. Two things it therefore must not do:
 *
 * 1. REVERSE A DRY RUN'S LOG. A dry run still records the sweeps it WOULD have
 *    made — that is what makes a shadow run worth reading. Those leads were
 *    never moved. "Undoing" them would reassign live leads to owners they were
 *    never taken from, from a list of moves that only ever existed on paper,
 *    and the undo would be the first thing all night to actually touch the CRM.
 *
 * 2. CLAIM SUCCESS IT DID NOT HAVE. The client short-circuits writes in dry
 *    mode and returns `{dry:true}` rather than throwing, so a dry undo counted
 *    every lead as restored and printed "Restored 12/12 leads" having done
 *    nothing. A false all-clear is worse than a crash here: a crash sends
 *    someone looking, an all-clear sends them to lunch while the leads sit in
 *    the pond.
 *
 * So undo always writes. It is a corrective action reversing writes that
 * already happened, and gating it behind BATTR_LIVE would be backwards —
 * someone who switches the system off after a bad night would find the undo
 * switched off with it.
 */
async function undo(apiKey, runId, log) {
  const path = join(LOG_DIR, `${runId}.json`);
  if (!existsSync(path)) throw new Error(`No sweep log found for run ${runId} (looked in ${path})`);

  const entry = JSON.parse(readFileSync(path, "utf8"));

  if (entry.dry) {
    throw new Error(
      `Run ${runId} was a DRY RUN — those ${entry.sweeps.length} sweeps never happened, so there is nothing to undo. ` +
        `Reversing them would move live leads to owners they were never taken from. Refusing.`
    );
  }
  const nudges = entry.nudges ?? [];
  if (!entry.sweeps.length && !nudges.length) {
    log(`Run ${runId} swept and nudged nothing. Nothing to undo.`);
    return;
  }

  // Deliberately NOT the caller's client: undo writes, whatever mode the run
  // that invoked it is in.
  const fub = new FubClient(apiKey, { dry: false, log });

  log(`Undoing ${entry.sweeps.length} sweeps and ${nudges.length} nudges from run ${runId} — THIS WRITES TO FOLLOW UP BOSS.`);

  let restored = 0;
  const failed = [];
  // A nudge is a note plus the warning stamp. Both go: the stamp is what arms a
  // sweep three days later, so leaving it behind would leave the lead on a clock.
  for (const nudge of nudges) {
    try {
      if (nudge.noteId) await fub.deleteNote(nudge.noteId);
      if (nudge.fields.length) await fub.updateFields(nudge.personId, Object.fromEntries(nudge.fields.map((f) => [f, null])));
      log(`  nudge on ${nudge.name} (#${nudge.personId}) reversed${nudge.noteId ? "" : " — NOTE ID WAS NOT RECORDED, delete the note by hand"}`);
    } catch (err) {
      failed.push(`nudge on ${nudge.name} (#${nudge.personId}): ${err.message}`);
    }
  }
  for (const sweep of entry.sweeps) {
    try {
      await fub.assign(sweep.personId, { userId: sweep.fromUserId, pondId: null });
      await fub.note(sweep.personId, `LeadSweep: sweep reversed — restored to ${sweep.fromUserName}.`);
      restored++;
    } catch (err) {
      failed.push(`${sweep.name} (#${sweep.personId}): ${err.message}`);
    }
  }
  log(`Restored ${restored}/${entry.sweeps.length} leads.`);

  // A partial undo leaves the database half-reversed. That has to be an error
  // exit, not a line in the middle of a log nobody scrolls back through.
  if (failed.length) {
    throw new Error(`${failed.length} lead(s) could not be restored and are still in the pond:\n  ${failed.join("\n  ")}`);
  }
}

// ------------------------------------------------------------------------ main

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const log = console.error;

  // Writing requires an explicit opt-in. Everything else is a dry run.
  // rules.forceDryRun is the in-code kill switch: no repository variable and no "live"
  // mode argument can write while it is true (only `undo`, handled above this line, can).
  const forceDry = rules.forceDryRun === true || process.env.BATTR_FORCE_DRY_RUN === "true";
  const dry = args.dry === true || process.env.BATTR_LIVE !== "true" || forceDry;
  const forcedDry = forceDry && args.dry !== true && process.env.BATTR_LIVE === "true";
  const runId = `${ptDate(AUDIT_DAY)}-${Date.now().toString(36).slice(-4)}`;

  const fub = new FubClient(process.env.FUB_API_KEY, { dry, log });

  if (args.undo) return undo(process.env.FUB_API_KEY, args.undo, log);

  log(`Battr audit ${runId} — ${dry ? "DRY RUN (no writes)" : "LIVE"}`);

  // 1. roster
  const [users, ponds] = await Promise.all([fub.users(), fub.ponds()]);
  log(`  ${users.length} users, ${ponds.length} ponds`);

  const pondByName = (name) => matchPond(ponds, name);
  const primaryPond = pondByName(rules.sweepPond);
  if (!primaryPond && !dry) throw new Error(`Sweep pond "${rules.sweepPond}" not found in FUB.`);

  // 2. population
  const smartListId = args.smartListId || process.env.BATTR_SMART_LIST_ID;
  const people = await fub.people({ smartListId });
  log(`  ${people.length} leads in the audit population`);

  // Stage changes, which FUB will not date for us: diff against last night's
  // stages. Must run before any lead is normalised, because it stamps
  // `stageUpdated` on the people it finds moved. See stages.mjs.
  const stageStatePath = join(LOG_DIR, "state", STAGE_STATE_FILE);
  const stageTracking = applyStageChanges(people, loadStageState(stageStatePath));
  saveStageState(stageStatePath, stageTracking.stages, stageTracking.since);
  log(
    stageTracking.baseline
      ? `  stage baseline recorded for ${stageTracking.tracked} leads — stage changes are counted from the next run`
      : `  ${stageTracking.moved} stage change(s) since the last run; ${stageTracking.recorded} lead(s) carry a recorded change`
  );

  // 3. activity → last touch
  // Never read less history than the longest window a list judges on. A short
  // read makes every lead last worked before its cutoff look never contacted.
  const lookbackDays = Math.max(rules.activityLookbackDays, longestCommWindowDays() + 4);
  if (lookbackDays !== rules.activityLookbackDays) {
    log(`  activity lookback raised ${rules.activityLookbackDays}d → ${lookbackDays}d to cover the longest list window`);
  }
  const since = new Date(Date.now() - lookbackDays * DAY_MS).toISOString();
  const activity = await fub.activity(since);
  const touchIndex = buildTouchIndex(activity, { aiCallSystems: rules.aiCallSystems, textRules: rules });
  log(
    `  ${activity.calls.length} calls, ${activity.texts.length} texts, ${activity.emails.length} emails since ${since.slice(0, 10)}`
  );

  // A channel FUB will not serve in bulk leaves the touch index incomplete, and
  // an incomplete touch index is the one state in which sweeping does real
  // damage: a lead an agent has only ever texted reads as never contacted, and
  // gets taken off the agent who actually worked it. Report, never sweep.
  const touchIncomplete = activity.unavailable ?? [];
  if (touchIncomplete.length) {
    for (const gap of touchIncomplete) {
      log(`  WARNING: ${gap.channel} could not be read — last-touch is incomplete`);
    }
    log("  SWEEPS DISABLED for this run: an incomplete touch index would sweep leads that were worked.");
  }

  // 4. classify
  //
  // Custom fields are resolved BEFORE classification, not after: list mode reads
  // `customBattrAtRiskSince` off each contact to enforce the warn-first
  // interlock, so the field's API name has to be known while normalizing.
  const fields = await resolveCustomFields(fub, log);

  // Live-stage clients and Appointment Set sweeps (Mike, 10 Dec 2026) act from
  // rules.liveStageActionsStartOn. Before it they are classified and previewed only.
  const liveStartOn = liveStageStartOn(rules);
  const liveOn = liveStageActionsOn(rules, ptDate(AUDIT_DAY));
  log(`  live-stage actions: ${liveOn ? "ON" : `preview only until ${liveStartOn}`}${liveOn && rules.appointmentSetSweeps ? " — Appointment Set sweeps with the team lists" : ""}`);
  log(`  blank-timeframe sweeps: ${rules.blankTimeframeSweeps ? "ON — Nurture 30/33 and Spoke with Customer 7/10 join the team lists" : "off"}`);
  // Classification is a closure because it reads the touch index, and the
  // backfill below can move last-touch forward for the leads that matter.
  // Running it again is cheaper and less error-prone than patching results.
  let contacts = [];
  // Rules that are configured but cannot fire against this account's data.
  // Collected during classification, surfaced at the top of the report.
  const unenforceable = [];

  /**
   * Leads the combined list never admitted, and why.
   *
   * These used to be invisible and then, worse, misleadingly visible. Before
   * the paused-agent fix, a lead owned by an exempt agent entered the list and
   * was marked "excluded" after the union, so the report's Excluded line
   * counted it. After the fix the same lead carries the paused marker and is
   * filtered at MEMBERSHIP, so it never reaches that line: the 22 Sep run
   * printed "Excluded: 10" where the night before printed 823, while auditing
   * exactly the same 813 leads.
   *
   * Nothing had changed about who was protected. The number that said so had
   * simply stopped counting most of them, which is the kind of silent drop this
   * report exists to prevent.
   */
  const passedOver = { beforeList: 0, pausedAgents: 0, pausedLeads: 0 };

  // Who is on a paused team. Roster data, resolved ONCE from /v1/teams rather
  // than read off each lead — Follow Up Boss returns no team membership on a
  // person, which is why this exclusion protected nobody for as long as it did.
  const paused = await resolvePausedOwners(fub, rules.excludeOwnerTeamNames, log);
  log(
    paused.enforceable
      ? `  paused teams: ${paused.matched.join(", ")} → ${paused.userIds.size} agent(s)`
      : `  paused teams: NOT RESOLVED (${rules.excludeOwnerTeamNames.join(", ") || "none configured"})`
  );

  const classifyPopulation = ({ quiet = false } = {}) => {
    const say = quiet ? () => {} : log;
    contacts = people.map((p) =>
      normalizeContact(p, touchIndex.get(p.id), fields, { pausedOwnerIds: paused.userIds })
    );

    let results;
    if (rules.mode === "lists") {
      const configured = lists.find((l) => l.audit_type === "combined_contact_lists");
      if (!configured) throw new Error("mode is 'lists' but no combined list is configured.");
      // Appointment Set joins the six from the live-stage start date (rules.appointmentSetSweeps).
      // Blank-timeframe Nurture / Spoke join when rules.blankTimeframeSweeps is on.
      const combined = combinedWithMembers(configured, extraMemberIds(rules, liveOn));

      const run = runCombinedList(contacts, combined, AUDIT_NOW);
      // SOI-owned blank-timeframe leads stay on the SOI path (and off Team Agent
      // clocks). Drop them here so skipIds does not hide them from soi-rules.
      const soiBlankOffTeam = (r) => rules.blankTimeframeSweeps && isSoiAgent(r.owner, rules) && isBlankTimeframeOnlyRecord(r);
      const teamRecords = run.records.filter((r) => !soiBlankOffTeam(r));
      const teamExcluded = run.excluded.filter((r) => !soiBlankOffTeam(r));
      if (run.missingMemberLists.length) {
        say(`  WARNING: member lists ${run.missingMemberLists.join(", ")} have no rule JSON — population is narrower than the live audit.`);
      }

      // Four of the six member lists branch on FUB timeframe. If we can't read it,
      // those lists silently come back empty rather than erroring — so say so.
      const unresolved = contacts.filter((c) => c.timeframeUnresolved).length;
      if (unresolved) {
        say(`  ${unresolved} nurture-stage contacts have no timeframe set — they still fall to CLEAN UP (1145), which reports and never sweeps.${rules.blankTimeframeSweeps ? " Team Agent blank Nurture / Spoke are also on lists 1163 / 1165." : ""}`);
      }

      // An id FUB returns that our table does not cover. Distinct from "blank":
      // blank is a data gap someone can fill in, an unmapped id means FUB added
      // a band and four lists are now quietly narrower than Battr's.
      const unknownIds = [...new Set(contacts.filter((c) => c.timeframeIdUnknown).map((c) => c.custom_fields.fub.system_timeframeId))];
      if (unknownIds.length) {
        say(`  WARNING: timeframe ids not in TIMEFRAME_IDS: ${unknownIds.join(", ")} — run inspect-fub-fields and extend the map, or those leads are audited by nothing.`);
      }

      // The combined list excludes an owner group, but that condition reads a
      // field FUB may not return on a person. If nobody has any group ids, the
      // exclusion cannot fire and the protection it implies does not exist.
      // THE INTERLOCK HAS TO BE READABLE, or it silently empties the sweep.
      //
      // Since 16 Sep every member list's neglected tier requires
      // `customBattrAtRiskSince` to be set — Battr's own rule. That makes an
      // unreadable stamp far more dangerous than it used to be: before, a null
      // stamp only skipped the sweep loop's second check; now it makes the
      // neglected tier unreachable for EVERY lead, and the run reports zero
      // neglected and looks like the healthiest night on record.
      //
      // Battr has been stamping leads daily for weeks, so a population with no
      // stamps at all is a read failure, not a clean database.
      const stamped = contacts.filter((c) => c.custom_fields.fub.customBattrAtRiskSince).length;
      if (!stamped && !unenforceable.some((u) => u.rule.startsWith("Warn-first"))) {
        // On 16 Sep this fired correctly and nobody saw it, because it went to
        // stderr while the report said "Neglected: 0" — the same log-only
        // mistake the owner-group warning had just been fixed for. A zero that
        // should be impossible belongs above the counts, not in a CI log.
        unenforceable.push({
          rule: "Warn-first interlock (At Risk Since)",
          why:
            "Not one contact carries the stamp, so no lead can reach the neglected tier and the zero below is a " +
            "READ FAILURE, not a clean database. Every neglected count in this report is meaningless until it is fixed.",
        });
      }
      if (!stamped) {
        say(
          `  WARNING: not one contact carries ${fields.atRiskSince || "customBattrAtRiskSince"} — the warn-first interlock ` +
            `cannot fire, so NO lead can reach the neglected tier and a zero here is a read failure, not a clean database. ` +
            `Check the field's API name with inspect-fub-fields before trusting tonight's neglected count.`
        );
      } else {
        say(`  ${stamped} contacts carry an At Risk Since stamp — the interlock is readable.`);
      }

      // Three distinct states, and collapsing them is what hid this for weeks.
      // "Nobody is on the paused team" and "the exclusion cannot fire" both
      // produce zero protected leads, but only the second is a defect.
      const markedLeads = contacts.filter((c) => (c.owner_group_ids ?? []).length).length;
      if (!paused.enforceable && !unenforceable.some((u) => u.rule.startsWith("Owner-group"))) {
        unenforceable.push({
          rule: `Owner-group exclusion (“${rules.excludeOwnerTeamNames.join(", ") || "none configured"}”)`,
          why: paused.missing.length
            ? `No Follow Up Boss team is named ${paused.missing.map((n) => `“${n}”`).join(" or ")}. ` +
              "A team name that matches nothing protects nobody, and it reads on the rule screen exactly " +
              "like a team that is simply empty."
            : "No paused team is configured, so no agent's leads are held back by team membership.",
        });
      } else if (paused.enforceable) {
        say(
          paused.userIds.size
            ? `  paused-agent exclusion ENFORCED: ${paused.userIds.size} agent(s), ${markedLeads} lead(s) held back`
            : `  paused-agent exclusion is enforceable but the team is empty — it holds back nobody today. ` +
              `That is a roster fact, not a fault; add an agent to “${paused.matched.join(", ")}” to use it.`
        );
      }
      passedOver.beforeList = teamExcluded.length;
      passedOver.pausedAgents = paused.userIds.size;
      // Names, so "who is on the paused team?" is answered in the report and not
      // by opening Follow Up Boss.
      passedOver.pausedNames = [...paused.userIds].map((id) => users.find((u) => u.id === id)?.name ?? `user #${id}`);
      passedOver.pausedLeads = markedLeads;
      say(`  ${teamRecords.length} in the combined list, ${teamExcluded.length} excluded by bucket/group`);

      // Two exclusions applied after the union, both surfaced as "excluded" in the
      // report rather than quietly vanishing from the counts.
      //
      // The source check cannot be left to the combined list's `lead_bucket_id !=
      // 82` condition: an unmapped source has a null bucket, and `null != 82` is
      // true, so an unclassified source would sail through regardless of
      // unmappedPolicy. isSourceAudited is the only thing that honours it.
      results = teamRecords.map((r) => {
        if (isExemptAgent(r.owner, rules)) {
          return { ...r, status: "excluded", reason: `exempt agent (${r.owner})` };
        }
        if (!isSourceAudited(r.source)) {
          return { ...r, status: "excluded", reason: `protected source (${r.source || "none"})` };
        }
        return r;
      });
      // Live-stage clients (Mike, 10 Dec 2026): classified here so pass 2 verifies them like
      // any candidate, then split out of `results` after the holds (see liveResults below).
      const inCombined = new Set([...teamRecords, ...teamExcluded].map((r) => r.id));
      results = results.concat(classifyLiveStages(contacts, rules, AUDIT_NOW, { combined, skipIds: inCombined }));
      // One-time SOI cleanup. After soiCleanupUntil this adds nobody, so the clocks
      // cannot stay on. Skip anyone already on a team list so a lead is never nudged twice.
      results = results.concat(
        classifySoiCompanyLeads(contacts, rules, AUDIT_NOW, { combined, skipIds: inCombined, auditDay: ptDate(AUDIT_DAY) })
      );
    } else {
      results = contacts.map((c) => classifySimple(c, touchIndex, rules, AUDIT_NOW));
    }
    return results;
  };

  let results = classifyPopulation();

  // Upcoming task / appointment hold (Mike, 10 Dec 2026). Two bulk GETs, read before
  // pass 2 so a held lead costs no per-person lookups. See commitments.mjs.
  const commitments = rules.holdOnUpcomingCommitment ? await loadCommitments(fub, ptDate(AUDIT_DAY), { log }) : null;
  const heldByCommitment = (id) => (commitments ? commitmentHold(id, commitments) : null);

  // 4b. BACKFILL THE CHANNEL FUB WOULD NOT SERVE IN BULK
  //
  // `/v1/textMessages` refuses a whole-database read, so the touch index above
  // is calls-only and the run will not sweep on it. But FUB serves one person's
  // thread happily, and only a few dozen leads are ever actionable — so ask
  // about those, per person, and fold the answers in.
  //
  // Folding is monotonic: it moves last-touch forward, never back. So a text
  // found here can only move a lead from neglected toward compliant. The pass
  // cannot make anyone newly sweepable, which is why it is safe to run before
  // the sweep decision rather than after.
  // 4c. PASS 2 — VERIFY EVERY CANDIDATE, PERSON BY PERSON
  //
  // Pass 1 (the bulk read above) is cheap and incomplete: FUB serves neither texts
  // nor emails in bulk, so a lead an agent has only texted or emailed reads as never
  // contacted. That is how the first live night flagged 1,063 leads against Battr's 14.
  //
  // Pass 2 fixes it at the source. EVERY lead pass 1 calls at risk or neglected is
  // looked up individually — its texts AND its emails — and the answers are folded
  // into the touch index. Folding only ever moves last-touch FORWARD, so this can
  // only take a lead OFF the list, never put one on. A lead with an agent text, email
  // or call inside the window drops out when the population is reclassified below.
  //
  // THE RULE THAT MATTERS: "no data" is never "no contact". If a lead's history
  // cannot be fetched (a failed lookup, an email whose origin cannot be told manual
  // from automated, or the night's lookup ceiling), that ONE lead is HELD — status
  // "unverified", never nudged, swept or emailed about, and listed in the report with
  // the reason. The rest of the night is not held hostage by it. Only a systemic
  // failure (more than rules.maxUnverifiedShare of lookups failing) holds everything.
  //
  // Request pacing and 429 / 5xx backoff are the client's (fub.mjs honours
  // Retry-After); rules.verifyPaceMs adds a pause between leads on top.
  let textBackfill = null;
  let emailBackfill = null;
  /** Person id → last AUTOMATED email. Never a touch; measured for the gap section. */
  const automatedAt = new Map();
  /** Person id → why this lead's history could not be verified. */
  const unverified = new Map();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const needTexts = Boolean(touchIncomplete.find((g) => g.channel === "texts")) && rules.perPersonTextBackfill;
  const needEmails = Boolean(rules.emailCountsAsTouch);
  if (needTexts || needEmails) {
    const countBy = () => ({
      atRisk: results.filter((r) => r.status === "at_risk").length,
      neglected: results.filter((r) => r.status === "neglected").length,
    });
    const candidates = results.filter((r) => (r.status === "at_risk" || r.status === "neglected") && !heldByCommitment(r.id));
    const toVerify = candidates.slice(0, rules.maxVerifyLeads);
    for (const over of candidates.slice(rules.maxVerifyLeads)) {
      unverified.set(over.id, `over tonight's verification ceiling (${rules.maxVerifyLeads} leads)`);
    }
    log(`  verifying ${toVerify.length} candidate leads person by person (${[needTexts && "texts", needEmails && "emails"].filter(Boolean).join(" + ")}; manual email only — automated does not count)...`);

    const before = countBy();
    const tally = { manual: 0, automated: 0, unknown: 0, skipped: 0, rows: 0 };
    let textRows = 0;
    let textFailed = 0;
    let emailFailed = 0;
    let sample = [];
    for (const cand of toVerify) {
      const why = [];
      if (needTexts) {
        try {
          const texts = await fub.textsForPerson(cand.id, since);
          textRows += texts.length;
          foldTouches(touchIndex, texts, "text", { textRules: rules });
        } catch (err) {
          textFailed++;
          why.push(`texts could not be read (${err.message})`);
        }
      }
      if (needEmails) {
        try {
          const rows = await fub.emailsForPerson(cand.id, since);
          if (sample.length < 40) sample = sample.concat(rows).slice(0, 40);
          const t = foldEmailTouches(touchIndex, rows, { personId: cand.id, automated: automatedAt });
          tally.manual += t.manual;
          tally.automated += t.automated;
          tally.unknown += t.unknown;
          tally.skipped += t.skipped;
          tally.rows += rows.length;
          if (t.unknown) why.push(`${t.unknown} email(s) could not be told manual from automated`);
        } catch (err) {
          emailFailed++;
          why.push(`emails could not be read (${err.message})`);
        }
      }
      if (why.length) unverified.set(cand.id, why.join("; "));
      if (rules.verifyPaceMs) await sleep(rules.verifyPaceMs);
    }

    results = classifyPopulation({ quiet: true });
    const after = countBy();
    const lookupsFailed = toVerify.filter((c) => unverified.has(c.id)).length;
    const systemic = toVerify.length >= 20 && lookupsFailed / toVerify.length > rules.maxUnverifiedShare;
    if (systemic) {
      touchIncomplete.push({
        channel: "verification",
        systemic: true,
        reason:
          `${lookupsFailed} of ${toVerify.length} per-person lookups failed (more than ${Math.round(rules.maxUnverifiedShare * 100)}%) — ` +
          `Follow Up Boss's history cannot be trusted tonight, so nothing is acted on.`,
      });
    }
    if (needTexts) {
      textBackfill = { attempted: toVerify.length, rows: textRows, failed: textFailed, complete: !systemic, before, after };
    }
    if (needEmails) {
      emailBackfill = {
        attempted: toVerify.length,
        ...tally,
        failed: emailFailed,
        complete: !systemic,
        before,
        after,
        origin: describeEmailOrigin(sample),
      };
    }
    log(
      `  verified: ${toVerify.length - lookupsFailed} of ${toVerify.length} candidates read cleanly, ${unverified.size} held as UNVERIFIED` +
        ` — at risk ${before.atRisk} → ${after.atRisk}, neglected ${before.neglected} → ${after.neglected}`
    );
    if (needEmails) {
      log(`  emails: ${tally.manual} manual, ${tally.automated} automated (ignored), ${tally.unknown} undetermined`);
      // Rows read and none usable is a shape problem, not an empty inbox, and it is
      // SYSTEMIC (every lead is affected), so it holds the whole night.
      if (tally.rows && tally.manual + tally.automated + tally.unknown === 0) {
        touchIncomplete.push({
          channel: "emails",
          systemic: true,
          reason:
            `${tally.rows} email row(s) were read and NONE could be used — every one lacked a person id or a ` +
            `timestamp we recognise. This is a row-shape problem, not an empty inbox. ` +
            `Fields seen: ${JSON.stringify(emailBackfill.origin.fields)}`,
        });
      }
    }
    // Held, not dropped: an unverified lead keeps its place in the report, but its
    // status takes it out of every nudge, sweep, digest and count that follows.
    results = results.map((r) =>
      unverified.has(r.id) && (r.status === "at_risk" || r.status === "neglected")
        ? { ...r, status: "unverified", unverifiedReason: unverified.get(r.id), wasStatus: r.status }
        : r
    );
  }

  // THE UPCOMING TASK / APPOINTMENT HOLD (Mike, 10 Dec 2026), on every list: a lead with an
  // open task due today or later, or an appointment today or later, is not nudged, swept or
  // escalated. A failed read holds every such lead. Held, not dropped: the report lists them.
  const commitmentHeld = [];
  results = results.map((r) => {
    if (r.status !== "at_risk" && r.status !== "neglected" && r.status !== "unverified") return r;
    const hold = heldByCommitment(r.id);
    if (!hold) return r;
    const held = {
      ...r,
      status: "held_upcoming",
      wasStatus: r.status === "unverified" ? r.wasStatus : r.status,
      holdKind: hold.kind,
      holdReason: hold.reason,
      heldList: r.liveStage ? r.liveList : r.soiList ? r.soiList : (r.source_list_ids ?? []).map((id) => listById(id)?.name ?? `#${id}`).join(" + "),
    };
    commitmentHeld.push(held);
    return held;
  });
  if (commitments) log(`  ${commitmentHeld.length} at-risk/neglected lead(s) held by an upcoming task or appointment`);

  // Live-stage clients leave `results` here: everything below that counts, nudges, sweeps or
  // compares against Battr reads the team lists only. They are acted on in 5a-live and 5d.
  const liveResults = results.filter((r) => r.liveStage);
  // SOI company leads leave the team-list counts (so they cannot trip maxNudgeBacklog
  // or move the Battr comparison) and rejoin only the sweep, on the normal caps.
  const soiResultsRaw = results.filter((r) => r.soiSweep);
  results = results.filter((r) => !r.liveStage);
  results = results.filter((r) => !r.soiSweep);

  // DNC (rules.dncSweepsToPond, Mike 30 Nov 2026): marked here so the sweep,
  // the agent email and the report all route them to Missed Opportunities.
  // If the pond flag is off, the 28 Nov exemption (dncExempt, never swept) still applies.
  const tagDnc = (r) => {
    if (r.status !== "at_risk" && r.status !== "neglected") return r;
    if (rules.dncSweepsToPond && rules.dncSweepPond && hasDncTag(r, rules)) return { ...r, dncToPond: true };
    if (isDncSweepExempt(r, rules)) return { ...r, dncExempt: true };
    return r;
  };
  results = results.map(tagDnc);
  const soiResults = soiResultsRaw.map(tagDnc);
  const atRisk = results.filter((r) => r.status === "at_risk");
  const neglected = results.filter((r) => r.status === "neglected");
  // Team sweeps stay on `neglected`. The one-time SOI cleanup is swept beside them
  // and does not enter the capped plan, so it cannot spend the 30-a-night budget.
  const teamSweepPopulation = neglected;
  const soiSweepPopulation = soiResults.filter((r) => r.status === "neglected");
  const sweepPopulation = teamSweepPopulation.concat(soiSweepPopulation);
  const dncToPond = results.filter((r) => r.dncToPond);
  const dncExempt = results.filter((r) => r.dncExempt);
  const dncNote = dncToPond.length
    ? ` (${dncToPond.length} DNC, routing to ${rules.dncSweepPond})`
    : dncExempt.length
      ? ` (${dncExempt.length} DNC-exempt from sweeps)`
      : "";
  log(`  ${atRisk.length} at risk, ${neglected.length} neglected${dncNote}`);
  const today = ptDate(AUDIT_DAY);
  const soiAtRiskN = soiResults.filter((r) => r.status === "at_risk").length;
  const soiNeglectedN = soiResults.filter((r) => r.status === "neglected").length;
  if (!soiCleanupOn(rules, today)) log(`  SOI cleanup is off (active through ${rules.soiCleanupUntil ?? "—"})`);
  else if (soiAtRiskN || soiNeglectedN) log(`  SOI cleanup through ${rules.soiCleanupUntil}: ${soiAtRiskN} at risk, ${soiNeglectedN} neglected (warned and swept in full; team caps untouched)`);
  const actions = { atRisk, neglected, nudged: [], alreadyFlagged: [], swept: [], heldBack: [], skipped: [] };

  const peopleById = new Map(people.map((p) => [p.id, p]));

  // Day filters gate each action independently. A blocked day is logged as a
  // skip with its reason — never silently dropped.
  // An incomplete touch signal blocks BOTH tiers, not just the sweep.
  //
  // Run 2026-09-04-e1vs held all 55 sweeps for exactly this reason and still
  // wrote 8 nudges. That is the wrong half to hold. A nudge stamps
  // `Battr At Risk Since`, and that stamp is the whole of the warn-first
  // interlock: a wrong nudge tonight is what arms a wrong sweep tomorrow, on a
  // night when the run has already decided it cannot trust its own evidence.
  //
  // The backfill above can restore a complete touch index for every lead an
  // action would touch. That removes the REASON sweeps are disabled, but not
  // the decision: acting on a backfilled index takes the number of leads that
  // can be swept from zero to non-zero, so it waits on an explicit opt-in
  // (`rules.sweepOnBackfilledTexts`) rather than switching itself on. Until
  // then the counts in the report are correct and nothing moves — which is the
  // state that makes the report comparable to Battr's nightly emails.
  // EVERY backfill has to be complete, not just the text one.
  //
  // This read `textBackfill?.complete === true` alone, which meant an email
  // pass that could not tell a manual send from an action-plan send pushed its
  // gap onto `touchIncomplete` and was then overruled by texts having gone
  // fine. The brake the email pass exists to pull did not reach the pedal.
  //
  // It cost nothing tonight because sweeps are off for an unrelated reason —
  // which is exactly how a fault like this survives to the day the flag flips.
  const backfills = [textBackfill, emailBackfill].filter(Boolean);
  const backfillsComplete = backfills.length > 0 && backfills.every((b) => b.complete === true);
  const touchComplete = touchIncomplete.length === 0 || backfillsComplete;
  const touchUsable = touchIncomplete.length === 0 || (backfillsComplete && rules.sweepOnBackfilledTexts === true);
  const touchReason = touchComplete
    ? "last-touch complete via per-person backfill, but rules.sweepOnBackfilledTexts is off"
    : "last-touch incomplete";
  // The single-lead live test. It lifts the backfill gate for ONE lead, and only
  // when every backfill came back complete — so the evidence is the same
  // evidence a real night would act on. It never sweeps: a test that moves a
  // lead between agents is not a test Mike signed off on.
  const only = args.only ?? null;
  const testOverride = only !== null && backfillsComplete;
  if (only !== null) {
    log(`  SINGLE-LEAD TEST for #${only}: ${testOverride ? "nudge only, backfills complete" : "backfills incomplete — nothing will be written"}`);
  }
  const nudgesAllowedToday = isDayAllowed(rules.nudgeDayFilter, AUDIT_DAY, rules.timezone) && touchUsable;
  const sweepsAllowedToday = isDayAllowed(rules.sweepDayFilter, AUDIT_DAY, rules.timezone) && touchUsable;
  // A start date for sweeping, kept apart from the pinned gate above: until it
  // arrives every night only warns. See rules.sweepsStartOn.
  const sweepsOnHold = Boolean(rules.sweepsStartOn) && ptDate(AUDIT_DAY) < rules.sweepsStartOn;
  // The test's own gate, kept apart so the two production gates above stay
  // exactly as the selftest pins them. It lifts one condition — the opt-in —
  // and only for the one lead named.
  const testNudgeAllowed = testOverride && isDayAllowed(rules.nudgeDayFilter, AUDIT_DAY, rules.timezone);
  if (!nudgesAllowedToday) log(`  nudges skipped: ${touchUsable ? `day filter "${rules.nudgeDayFilter}"` : touchReason}`);
  if (!sweepsAllowedToday) log(`  sweeps skipped: ${touchUsable ? `day filter "${rules.sweepDayFilter}"` : touchReason}`);
  if (sweepsOnHold) log(`  sweeps on hold until ${rules.sweepsStartOn} — nudges only until then`);

  const sweepLog = { runId, timestamp: new Date().toISOString(), dry, sweeps: [] };
  // Every nudge records the lead and the note it wrote, which is all undo needs.
  sweepLog.only = only;
  sweepLog.nudges = [];

  // Do-not-contact leads (rules.noContact*) are moved to a pond, never nudged, and
  // kept out of the agent digests — "reach out" is the wrong thing to tell an agent
  // about a lead tagged NOCONTACT.
  const isNoContactLead = (r) =>
    Boolean(rules.noContactPond) && !BATTR_PARITY && hasAny(r.tags ?? [], rules.noContactTags) && hasAny([r.stage], rules.noContactStages);
  /** No-timeframe Nurture leads not nudged tonight because of the nightly cap; hidden from the digests until they are. */
  const capHeldIds = new Set();
  let noTimeframeNudged = 0;

  // 5a. nudge
  //
  // HARD CAPS FIRST (rules.maxNudges*). Work out what tonight's nudges would be —
  // every verified at-risk lead not already warned — then cap it: over the nightly
  // total the run does nothing and the list goes to Mike; otherwise at most
  // `maxNudgesPerAgentPerNight` per agent. This is planned even on a dry run, so the
  // report shows the list the real run would have acted on.
  const nudgeQueue = [];
  // Blank-timeframe Nurture / Spoke stay off the team nudge queue so a few
  // thousand never-warned leads cannot trip maxNudgeBacklog or crowd Hot Leads
  // and the timeframe lists out of the 50-a-night batch.
  const blankNudgeQueue = [];
  const isBlankTimeframeLead = (lead) =>
    Boolean(rules.blankTimeframeSweeps) && (lead.source_list_ids ?? []).some((id) => BLANK_TIMEFRAME_LIST_IDS.includes(id));
  for (const lead of atRisk) {
    if (only !== null && lead.id !== only) continue;
    const person = peopleById.get(lead.id);
    // Warned AND not worked since: a stamp older than the agent's last touch is a warning
    // for an earlier stretch of silence, so the lead is warned again (see warningIsCurrent).
    const alreadyFlagged = fields.atRiskSince ? Boolean(lead.contact?.custom_fields?.fub?.customBattrAtRiskSince) : false;
    if (alreadyFlagged) {
      actions.alreadyFlagged.push(lead);
      continue;
    }
    if (isNoContactLead(lead)) continue; // moved to a pond, not nudged
    if (isBlankTimeframeLead(lead)) blankNudgeQueue.push(lead);
    else nudgeQueue.push(lead);
  }
  const nudgePlan =
    only === null
      ? planCaps(nudgeQueue, {
          perAgent: rules.maxNudgesPerAgentPerNight,
          total: rules.maxNudgesPerNight,
          batch: rules.maxNudgesPerNight, // a backlog is worked down 50 a night, most overdue first...
          ceiling: rules.maxNudgeBacklog, // ...and only a night past this is a fault
          rank: overdueDays,
        })
      : { tripped: false, total: nudgeQueue.length, send: nudgeQueue, sendIds: new Set(nudgeQueue.map((l) => l.id)), held: [], heldIds: new Set() };
  actions.nudgePlan = nudgePlan;
  if (nudgePlan.tripped) {
    log(`  NUDGE CEILING TRIPPED: ${nudgePlan.total} nudges would go out, over the sanity ceiling of ${rules.maxNudgeBacklog} — NOTHING is nudged tonight; the list goes to ${rules.alertEmail}`);
  } else if (nudgePlan.held.length) {
    log(`  nudging ${nudgePlan.send.length} of ${nudgePlan.total} eligible tonight (${rules.maxNudgesPerNight} a night, ${rules.maxNudgesPerAgentPerNight} per agent, most overdue first); ${nudgePlan.held.length} wait their turn, about ${nudgePlan.nightsToClear} night(s) to clear`);
    for (const h of nudgePlan.held) actions.heldBack.push(h);
  }
  const blankAtRiskDays = (lead) => {
    const id = (lead.source_list_ids ?? []).find((listId) => BLANK_TIMEFRAME_LIST_IDS.includes(listId));
    return Number(listById(id)?.at_risk_filters?.groups?.[0]?.[0]?.value) || 30;
  };
  const blankNudgePlan =
    only === null
      ? planLiveNudges(
          blankNudgeQueue.map((lead) => ({ ...lead, liveClock: { atRiskDays: blankAtRiskDays(lead) } })),
          {
            mainSend: nudgePlan.tripped ? [] : nudgePlan.send,
            perAgent: rules.maxNudgesPerAgentPerNight,
            batch: rules.maxNoTimeframeNudgesPerRun ?? 150,
          }
        )
      : { tripped: false, total: blankNudgeQueue.length, send: blankNudgeQueue, sendIds: new Set(blankNudgeQueue.map((l) => l.id)), held: [], heldIds: new Set() };
  actions.blankNudgePlan = blankNudgePlan;
  for (const id of blankNudgePlan.heldIds) capHeldIds.add(id);
  if (blankNudgePlan.held.length) {
    log(`  blank-timeframe nudges: ${blankNudgePlan.send.length} of ${blankNudgePlan.total} eligible tonight (${rules.maxNoTimeframeNudgesPerRun} a night, ${rules.maxNudgesPerAgentPerNight} per agent shared with team-list nudges); ${blankNudgePlan.held.length} wait their turn`);
    for (const h of blankNudgePlan.held) actions.heldBack.push(h);
  }

  if ((args.stage === "both" || args.stage === "at-risk") && (nudgesAllowedToday || testNudgeAllowed) && (only === null || testNudgeAllowed)) {
    if (only !== null && !atRisk.some((l) => l.id === only)) {
      log(`  #${only} is not at risk tonight (or is excluded) — the test wrote nothing.`);
    }
    for (const lead of [...nudgePlan.send, ...blankNudgePlan.send]) {
      const person = peopleById.get(lead.id);
      // Warned AND not worked since: a stamp older than the agent's last touch is a warning
    // for an earlier stretch of silence, so the lead is warned again (see warningIsCurrent).
    const alreadyFlagged = fields.atRiskSince ? Boolean(lead.contact?.custom_fields?.fub?.customBattrAtRiskSince) : false;

      if (alreadyFlagged) {
        actions.alreadyFlagged.push(lead);
        continue;
      }
      if (isNoContactLead(lead)) continue; // moved to a pond, not nudged
      if ((lead.source_list_ids ?? []).some((id) => BLANK_TIMEFRAME_LIST_IDS.includes(id))) {
        if (noTimeframeNudged >= rules.maxNoTimeframeNudgesPerRun) {
          capHeldIds.add(lead.id);
          continue;
        }
        noTimeframeNudged++;
      }
      try {
        const created = await fub.note(lead.id, rules.nudgeNote(lead));
        {
          // What undo needs to put this lead back exactly as it was. Recorded
          // for every nudge, not just a single-lead test, so a whole night's
          // notes and stamps can be reversed along with its sweeps.
          sweepLog.nudges.push({
            personId: lead.id,
            name: lead.name,
            owner: lead.owner,
            source: lead.source,
            noteId: created?.id ?? null,
            fields: fields.atRiskSince ? [fields.atRiskSince, ...(fields.lastNudged ? [fields.lastNudged] : [])] : [],
          });
        }
        if (fields.atRiskSince) {
          await fub.updateFields(lead.id, {
            [fields.atRiskSince]: today,
            ...(fields.lastNudged ? { [fields.lastNudged]: today } : {}),
          });
          // Mirror the stamp onto the in-memory contact so tonight's agent
          // email can name this lead's first sweep night (warning + grace).
          if (lead.contact) {
            lead.contact.custom_fields ??= {};
            lead.contact.custom_fields.fub ??= {};
            lead.contact.custom_fields.fub.customBattrAtRiskSince = today;
          }
        }
        actions.nudged.push(lead);
      } catch (err) {
        log(`  nudge failed for ${lead.name} (#${lead.id}): ${err.message}`);
      }
    }
  }

  // 5a-live. LIVE-STAGE NUDGES (Mike, 10 Dec 2026). Never swept. Their own nightly batch
  // (rules.maxLiveStageNudgesPerNight, most overdue first) so a backlog of stale stages can
  // neither trip the team-list ceiling nor crowd those nudges out; the per-agent limit is
  // shared with the team-list nudges planned above.
  const liveWarned = (l) => (fields.atRiskSince ? Boolean(l.contact?.custom_fields?.fub?.customBattrAtRiskSince) : false);
  const liveNudgePlan = planLiveNudges(
    liveResults.filter((l) => l.status === "at_risk" && !liveWarned(l)),
    {
      mainSend: [...(nudgePlan.tripped ? [] : nudgePlan.send), ...blankNudgePlan.send],
      perAgent: rules.maxNudgesPerAgentPerNight,
      batch: rules.maxLiveStageNudgesPerNight ?? 25,
    }
  );
  actions.liveNudgePlan = liveNudgePlan;
  actions.liveNudged = [];
  if (liveOn && only === null && (args.stage === "both" || args.stage === "at-risk") && nudgesAllowedToday) {
    for (const lead of liveNudgePlan.send) {
      try {
        const created = await fub.note(lead.id, rules.liveStageNudgeNote(lead));
        sweepLog.nudges.push({
          personId: lead.id,
          name: lead.name,
          owner: lead.owner,
          source: lead.source,
          noteId: created?.id ?? null,
          fields: fields.atRiskSince ? [fields.atRiskSince, ...(fields.lastNudged ? [fields.lastNudged] : [])] : [],
          liveStage: lead.stage,
        });
        if (fields.atRiskSince) {
          await fub.updateFields(lead.id, {
            [fields.atRiskSince]: today,
            ...(fields.lastNudged ? { [fields.lastNudged]: today } : {}),
          });
          if (lead.contact) {
            lead.contact.custom_fields ??= {};
            lead.contact.custom_fields.fub ??= {};
            lead.contact.custom_fields.fub.customBattrAtRiskSince = today;
          }
        }
        actions.liveNudged.push(lead);
      } catch (err) {
        log(`  live-stage nudge failed for #${lead.id}: ${err.message}`);
      }
    }
    log(`  live-stage nudges: ${actions.liveNudged.length} of ${liveNudgePlan.total} at risk and not yet warned; ${liveNudgePlan.held.length} wait their turn`);
  } else {
    log(`  live-stage nudges NOT sent tonight (${!liveOn ? `start date ${liveStartOn}` : only !== null ? "single-lead test" : !nudgesAllowedToday ? "nudges not allowed tonight" : "stage not selected"}) — ${liveNudgePlan.send.length} would go`);
  }

  // 5a-soi. One-time SOI cleanup. Every eligible lead is warned in this run.
  // Deliberately not planCaps / planLiveNudges: those would trip maxNudgeBacklog
  // or spend maxNudgesPerAgentPerNight, and this cleanup must not touch either.
  const soiWarned = (l) => (fields.atRiskSince ? Boolean(l.contact?.custom_fields?.fub?.customBattrAtRiskSince) : false);
  const soiEligible = (kind) =>
    soiResults.filter((l) => l.soiKind === kind && l.status === "at_risk" && !soiWarned(l) && !isNoContactLead(l));
  const soiPlan = (queue) => ({
    total: queue.length,
    send: queue,
    sendIds: new Set(queue.map((l) => l.id)),
    held: [],
    heldIds: new Set(),
  });
  const soiLiveNudgePlan = soiPlan(soiEligible("live"));
  const soiNoTimeframeNudgePlan = soiPlan(soiEligible("no-timeframe"));
  actions.soiLiveNudgePlan = soiLiveNudgePlan;
  actions.soiNoTimeframeNudgePlan = soiNoTimeframeNudgePlan;
  actions.soiNudged = [];
  const soiNudgeSend = [...soiLiveNudgePlan.send, ...soiNoTimeframeNudgePlan.send];
  if (only === null && (args.stage === "both" || args.stage === "at-risk") && nudgesAllowedToday) {
    for (const lead of soiNudgeSend) {
      try {
        const created = await fub.note(lead.id, rules.nudgeNote(lead));
        sweepLog.nudges.push({
          personId: lead.id,
          name: lead.name,
          owner: lead.owner,
          source: lead.source,
          noteId: created?.id ?? null,
          fields: fields.atRiskSince ? [fields.atRiskSince, ...(fields.lastNudged ? [fields.lastNudged] : [])] : [],
          soiKind: lead.soiKind,
        });
        if (fields.atRiskSince) {
          await fub.updateFields(lead.id, {
            [fields.atRiskSince]: today,
            ...(fields.lastNudged ? { [fields.lastNudged]: today } : {}),
          });
          if (lead.contact) {
            lead.contact.custom_fields ??= {};
            lead.contact.custom_fields.fub ??= {};
            lead.contact.custom_fields.fub.customBattrAtRiskSince = today;
          }
        }
        actions.soiNudged.push(lead);
      } catch (err) {
        log(`  SOI nudge failed for #${lead.id}: ${err.message}`);
      }
    }
    log(
      `  SOI nudges: ${actions.soiNudged.length} sent ` +
        `(${soiLiveNudgePlan.total} live-stage, ${soiNoTimeframeNudgePlan.total} on the 30/33 clock); none held for a cap`
    );
  } else if (soiNudgeSend.length) {
    log(`  SOI nudges NOT sent tonight — ${soiNudgeSend.length} would go`);
  }

  // 5b. sweep
  //
  // HARD CAPS (rules.maxSweeps*). The leads that could be swept on paper — neglected,
  // verified, warned, not exempt, audited source — are counted first. Over the nightly
  // total the run sweeps NOTHING and the list goes to Mike; otherwise at most
  // `maxSweepsPerAgentPerNight` leave any one agent in a night. The existing per-run
  // and per-pond caps still apply on top.
  const stampOf = (l) => l.contact?.custom_fields?.fub?.customBattrAtRiskSince ?? null;
  const sweepReady = (l) =>
    !isExemptAgent(l.owner, rules) &&
    isSourceAudited(l.source) &&
    !hasAny(l.tags, rules.reportOnlyTags) &&
    !l.dncExempt &&
    (!rules.requireWarningBeforeSweep || (fields.atRiskSince ? Boolean(stampOf(l)) : false)) &&
    !warningGraceHold(l, stampOf(l), rules, AUDIT_DAY);
  // Team lists only. The SOI cleanup is not in this plan, so a few hundred of
  // those leads cannot spend the 30-a-night / 10-per-agent budget.
  const sweepOnPaper = teamSweepPopulation.filter(sweepReady);
  const soiSweepReady = soiSweepPopulation.filter(sweepReady);
  // BATCH, NOT A BREAKER (Mike, 28 Nov 2026): over the nightly number the most overdue go
  // tonight and the rest wait for the next sweep night. The nightly batch is the smaller of
  // `maxSweepsPerNight` and the per-run cap, so the plan matches what can actually move.
  const sweepBatch = Math.min(rules.maxSweepsPerNight, args.maxSweeps ?? rules.maxSweepsPerRun);
  // SOI-first is a temporary opening-night override (rules.prioritizeSoiSweepsUntil).
  // After that date, and for nudges always, order stays most overdue first.
  const soiFirst = prioritizeSoiSweepsOn(rules, AUDIT_DAY);
  const sweepOrderNote = soiFirst ? "SOI agents first, then most overdue" : "most overdue first";
  const sweepPlan =
    only === null
      ? planCaps(sweepOnPaper, {
          perAgent: rules.maxSweepsPerAgentPerNight,
          total: rules.maxSweepsPerNight,
          batch: sweepBatch,
          ceiling: rules.maxSweepBacklog ?? Infinity,
          batchVerb: "swept",
          rank: overdueDays,
          priority: soiFirst ? (l) => (isSoiAgent(l.owner, rules) ? 1 : 0) : () => 0,
          orderNote: sweepOrderNote,
        })
      : { tripped: false, total: 0, send: [], sendIds: new Set(), held: [], heldIds: new Set() };
  sweepPlan.batch = sweepBatch;
  sweepPlan.onHold = sweepsOnHold;
  sweepPlan.soiFirst = soiFirst;
  actions.sweepPlan = sweepPlan;
  const sweepWhen = sweepsOnHold ? `on the first sweep night (${rules.sweepsStartOn})` : "tonight";
  const soiInBatch = sweepPlan.send.filter((l) => isSoiAgent(l.owner, rules)).length;
  const soiLog = soiFirst && !sweepPlan.tripped && sweepPlan.send.length
    ? `; ${soiInBatch} of tonight's ${sweepPlan.send.length} are SOI-owned (SOI agents go first through ${rules.prioritizeSoiSweepsUntil})`
    : soiFirst
      ? `; SOI-owned leads go first through ${rules.prioritizeSoiSweepsUntil}`
      : "";
  if (sweepPlan.tripped) {
    log(`  SWEEP CEILING TRIPPED: ${sweepPlan.total} leads could be swept ${sweepWhen}, over the fault ceiling of ${rules.maxSweepBacklog} — NOTHING would be swept; the list goes to ${rules.alertEmail}`);
  } else if (sweepPlan.held.length) {
    log(
      `  ${sweepsOnHold ? "PREVIEW for the first sweep night: " : ""}${sweepPlan.send.length} of ${sweepPlan.total} sweepable leads are eligible ${sweepWhen} ` +
        `(${sweepBatch} a night, ${rules.maxSweepsPerAgentPerNight} per agent, ${sweepOrderNote}); ${sweepPlan.held.length} wait for later nights, about ${sweepPlan.nightsToClear} night(s) to clear` +
        soiLog
    );
  } else if (soiFirst && sweepPlan.total) {
    log(
      `  ${sweepsOnHold ? "PREVIEW for the first sweep night: " : ""}${sweepPlan.send.length} of ${sweepPlan.total} sweepable leads are eligible ${sweepWhen} (${sweepOrderNote}${soiLog})`
    );
  }
  if ((args.stage === "both" || args.stage === "neglected") && !sweepsOnHold && sweepsAllowedToday && only === null) {
    // Walk the whole team neglected queue, not the pre-cut batch. Caps count sweeps
    // that land. A hold discovered here (exempt, unwarned, pond missing, pond full, a
    // failed write) does not consume the nightly batch, the agent's 10, or the
    // pond's 25, so the next eligible lead fills the slot. An email reply is not
    // one of those holds (Mike, 17 Dec 2026: emails do not count).
    // The one-time SOI cleanup is not in this queue, so it cannot spend those slots.
    const counts = { sent: 0, agents: new Map(), ponds: new Map() };
    const sweepHolds = [];
    const sweepOrdered = orderForCaps(teamSweepPopulation, {
      rank: overdueDays,
      priority: soiFirst ? (l) => (isSoiAgent(l.owner, rules) ? 1 : 0) : () => 0,
    });
    const holdSweep = (lead, reason) => {
      const held = { ...lead, holdReason: reason };
      sweepHolds.push(held);
      actions.heldBack.push(held);
    };
    // Same gates as sweepOnPaper, re-checked here so a later edit to classification
    // cannot let a lead through, and so a lead that fails one is listed with that
    // reason instead of occupying a slot.
    const sweepSkipReason = (lead) => {
      if (lead.dncExempt) {
        return `DNC-exempt: DNC tag and more than ${rules.dncSweepExemption.minDaysSinceTouch} days quiet — one call a month, never swept`;
      }
      if (hasAny(lead.tags, rules.reportOnlyTags)) return "report-only tag (unworkable contact info)";
      if (isExemptAgent(lead.owner, rules)) return `exempt agent (${lead.owner})`;
      if (!isSourceAudited(lead.source)) return `protected source (${lead.source || "none"})`;
      // The warn-first interlock: no sweep unless a previous run already warned
      // the agent and stamped the lead.
      if (rules.requireWarningBeforeSweep) {
        const warned = fields.atRiskSince ? Boolean(lead.contact?.custom_fields?.fub?.customBattrAtRiskSince) : false;
        if (!warned) return lead.contact?.staleWarning ? "warned before, then worked — needs a fresh warning" : "never warned — interlock held the sweep";
      }
      const graceHold = warningGraceHold(lead, stampOf(lead), rules, AUDIT_DAY);
      if (graceHold) return graceHold;
      return null;
    };
    const pondOf = (candidate) => {
      // Battr's "Pond Assignments" rule set: 10 days old or newer to Money Time,
      // older to Shark Tank. Lead age, and nothing else (DNC routes apart).
      const routed = pondForSweep(candidate, rules);
      const pond = pondByName(routed.pondName);
      return pond ? { id: pond.id, name: pond.name } : { id: null, name: routed.pondName };
    };

    for (const lead of sweepOrdered) {
      if (sweepPlan.tripped) break; // over the fault ceiling: nothing moves
      const decision = sweepSlotDecision(lead, counts, {
        perAgent: rules.maxSweepsPerAgentPerNight,
        batch: sweepBatch,
        pondCap: rules.maxSweepsPerPond,
        orderNote: sweepOrderNote,
        skip: sweepSkipReason,
        pondOf,
      });
      if (decision.action === "hold") {
        holdSweep(lead, decision.reason);
        continue;
      }

      const pond = decision.pond;
      const person = peopleById.get(lead.id);
      const record = {
        personId: lead.id,
        name: lead.name,
        previousOwner: lead.owner,
        fromUserId: lead.ownerId,
        fromUserName: lead.owner,
        toPondId: pond.id,
        pondName: pond.name,
        daysSinceTouch: lead.daysSinceTouch,
        source: lead.source,
        atRiskSince: lead.contact?.custom_fields?.fub?.customBattrAtRiskSince ?? (fields.atRiskSince ? person?.[fields.atRiskSince] : null),
      };

      try {
        await fub.note(lead.id, lead.dncToPond && rules.dncSweepNote ? rules.dncSweepNote(record) : rules.sweepNote(record));
        await fub.assign(lead.id, {
          userId: null,
          pondId: pond.id,
          fields: fields.lastSwept ? { [fields.lastSwept]: today } : {},
        });
        actions.swept.push(record);
        sweepLog.sweeps.push(record);
        counts.sent += 1;
        const agent = lead.owner ?? "(unassigned)";
        counts.agents.set(agent, (counts.agents.get(agent) ?? 0) + 1);
        counts.ponds.set(pond.id, (counts.ponds.get(pond.id) ?? 0) + 1);
      } catch (err) {
        // The slot stays open: counts are unchanged, so the next eligible lead can take it.
        log(`  sweep failed for ${lead.name} (#${lead.id}): ${err.message}`);
        holdSweep(lead, `sweep failed: ${err.message}`);
      }
    }
    if (!sweepPlan.tripped) {
      const capHold = (reason) => /per-agent limit|waiting its turn/.test(reason ?? "");
      sweepPlan.held = sweepHolds.filter((h) => capHold(h.holdReason));
      sweepPlan.heldIds = new Set(sweepPlan.held.map((h) => h.id));
      const sweptIds = new Set(actions.swept.map((s) => s.personId));
      // Keep the original lead records (stage, owner, source) so the report can
      // still say which of tonight's batch were Appointment Set or SOI-owned.
      sweepPlan.send = sweepOrdered.filter((lead) => sweptIds.has(lead.id));
      sweepPlan.sendIds = sweptIds;
      log(`  swept ${sweepPlan.send.length} (batch ${sweepBatch}; a hold at sweep time does not leave the slot empty)`);
    }

    // One-time SOI cleanup. Same safety gates, no nightly / per-agent / per-pond
    // cap, and the team `counts` above are not touched.
    const soiOrdered = orderForCaps(soiSweepPopulation, {
      rank: (l) => (l.daysSinceTouch ?? 0) - (l.liveClock?.atRiskDays ?? 0),
    });
    let soiSwept = 0;
    for (const lead of soiOrdered) {
      const skip = sweepSkipReason(lead);
      if (skip) {
        holdSweep(lead, skip);
        continue;
      }
      const pond = pondOf(lead);
      if (!pond?.id) {
        holdSweep(lead, `sweep pond "${pond?.name || "unknown"}" not found in FUB`);
        continue;
      }
      const person = peopleById.get(lead.id);
      const record = {
        personId: lead.id,
        name: lead.name,
        previousOwner: lead.owner,
        fromUserId: lead.ownerId,
        fromUserName: lead.owner,
        toPondId: pond.id,
        pondName: pond.name,
        daysSinceTouch: lead.daysSinceTouch,
        source: lead.source,
        atRiskSince: lead.contact?.custom_fields?.fub?.customBattrAtRiskSince ?? (fields.atRiskSince ? person?.[fields.atRiskSince] : null),
        soiSweep: true,
      };
      try {
        await fub.note(lead.id, lead.dncToPond && rules.dncSweepNote ? rules.dncSweepNote(record) : rules.sweepNote(record));
        await fub.assign(lead.id, {
          userId: null,
          pondId: pond.id,
          fields: fields.lastSwept ? { [fields.lastSwept]: today } : {},
        });
        actions.swept.push(record);
        sweepLog.sweeps.push(record);
        soiSwept++;
      } catch (err) {
        log(`  SOI sweep failed for ${lead.name} (#${lead.id}): ${err.message}`);
        holdSweep(lead, `sweep failed: ${err.message}`);
      }
    }
    if (soiOrdered.length) log(`  SOI cleanup swept ${soiSwept} of ${soiSweepReady.length} ready (${soiOrdered.length} neglected; not counted against the team batch of ${sweepBatch})`);
  }

  // 5c. Do-not-contact leads → Missed Opportunities. Same gates as a sweep.
  let noContactHeld = 0;
  if (rules.noContactPond && (args.stage === "both" || args.stage === "neglected") && !sweepsOnHold && sweepsAllowedToday && only === null) {
    const moPond = ponds.find((p) => lower(p.name).includes(lower(rules.noContactPond)));
    if (!moPond) {
      log(`  NOCONTACT: no pond matching "${rules.noContactPond}" in Follow Up Boss — nothing moved`);
    } else {
      const movedAlready = new Set(actions.swept.map((x) => x.personId));
      let moved = 0;
      for (const lead of [...results, ...soiResults].filter((r) => (r.status === "at_risk" || r.status === "neglected") && isNoContactLead(r))) {
        if (movedAlready.has(lead.id) || isExemptAgent(lead.owner, rules) || !isSourceAudited(lead.source)) continue;
        if (moved >= rules.maxNoContactMovesPerRun) {
          noContactHeld++;
          continue;
        }
        const record = {
          personId: lead.id,
          name: lead.name,
          previousOwner: lead.owner,
          fromUserId: lead.ownerId,
          fromUserName: lead.owner,
          toPondId: moPond.id,
          pondName: moPond.name,
          daysSinceTouch: lead.daysSinceTouch,
          source: lead.source,
          atRiskSince: null,
          reason: "NOCONTACT",
        };
        try {
          await fub.note(lead.id, rules.noContactNote(record));
          await fub.assign(lead.id, { userId: null, pondId: moPond.id, fields: fields.lastSwept ? { [fields.lastSwept]: today } : {} });
          actions.swept.push(record);
          sweepLog.sweeps.push(record);
          moved++;
        } catch (err) {
          log(`  NOCONTACT move failed for ${lead.name} (#${lead.id}): ${err.message}`);
        }
      }
      log(`  NOCONTACT → ${moPond.name}: ${moved} moved${noContactHeld ? `, ${noContactHeld} waiting for the next night (cap ${rules.maxNoContactMovesPerRun})` : ""}`);
    }
  }
  // 5d. ESCALATION DIGEST (Mike, 10 Dec 2026). Neglected live-stage clients (past the second
  // number AND already warned) go on one nightly email to rules.escalateTo, grouped by stage.
  // Appointment Set only when rules.appointmentSetEscalates is on. Never a sweep.
  const sweptTonight = new Set(actions.swept.map((s) => s.personId));
  const escalation = buildEscalationDigest(
    [...liveResults, ...results].filter((r) => escalates(r, rules) && !sweptTonight.has(r.id)),
    rules,
    { auditDay: today }
  );
  const escalationDelivery = { sent: false, reason: null, to: null };
  if (!liveOn) escalationDelivery.reason = `preview — live-stage actions start ${liveStartOn}`;
  else if (only !== null) escalationDelivery.reason = "single-lead test";
  else if (!touchUsable) escalationDelivery.reason = touchReason;
  else if (!escalation.total) escalationDelivery.reason = "nobody past the line tonight";
  else if (dry) escalationDelivery.reason = "dry run";
  else if (!mailConfigured()) escalationDelivery.reason = "RESEND_API_KEY is not set";
  else {
    const to = users.find((u) => Number(u.id) === Number(rules.escalateTo?.fubUserId))?.email;
    if (!to) escalationDelivery.reason = `no email on FUB user #${rules.escalateTo?.fubUserId}`;
    else {
      try {
        await sendMail({ to, subject: escalationSubject(escalation), text: renderEscalationText(escalation), html: renderEscalationHtml(escalation) });
        escalationDelivery.sent = true;
        escalationDelivery.to = to;
      } catch (err) {
        escalationDelivery.reason = `send failed: ${err.message}`;
      }
    }
  }
  log(`  escalation digest (${rules.escalateTo?.name ?? "—"}): ${escalation.total} lead(s)${escalationDelivery.sent ? " — sent" : ` — not sent (${escalationDelivery.reason})`}`);

  if (capHeldIds.size) log(`  ${capHeldIds.size} blank-timeframe Nurture / Spoke leads wait for a later night (nudge cap ${rules.maxNoTimeframeNudgesPerRun} a night)`);

  // An over-the-cap night is a fault, not a night's work. Nothing was done; Mike is
  // emailed the whole list so a person decides what it means. (On a dry run the
  // nightly report is already that email and carries the same list.)
  for (const [kind, plan, limit] of [
    ["nudges", nudgePlan, rules.maxNudgeBacklog],
    ["sweeps", sweepPlan, rules.maxSweepBacklog],
  ]) {
    if (!plan.tripped) continue;
    // Before sweeping starts, a sweep alarm is a PREVIEW of the first sweep night, not news about tonight.
    const preview = kind === "sweeps" && sweepsOnHold;
    const when = preview ? `on the first sweep night (${rules.sweepsStartOn})` : "tonight";
    actions.skipped.push({ what: kind, count: plan.total, reason: `over the ${limit} sanity ceiling${preview ? " (preview for the first sweep night)" : ""} — nothing done, the list goes to ${rules.alertEmail}` });
    const subject = preview
      ? `Battr preview: ${plan.total} sweeps would be eligible on the first sweep night (${rules.sweepsStartOn}) — over the ${limit} ceiling, so nothing would move`
      : `Battr: ${plan.total} ${kind} would go out tonight — over the ${limit} limit, so NOTHING was done`;
    const text =
      `The audit found ${plan.total} ${kind} to do ${when}. The sanity ceiling is ${limit} (${kind === "nudges" ? rules.maxNudgesPerAgentPerNight : rules.maxSweepsPerAgentPerNight} per agent), ` +
      `so ${preview ? "none of them would be done" : "it did none of them"}. A night this size usually means the evidence is wrong, not that ${plan.total} leads went quiet.` +
      (preview ? ` Nothing is swept before ${rules.sweepsStartOn}; this is a preview.` : "") +
      `\n\n` +
      renderCapList(plan.held);
    if (dry) {
      log(`  (dry run) ${kind} over the limit — the nightly report carries the list`);
    } else if (mailConfigured()) {
      try {
        await sendMail({ to: rules.alertEmail, subject, text });
        log(`  emailed ${rules.alertEmail} the ${plan.total} ${kind} that would have gone out`);
      } catch (err) {
        log(`  could NOT email the over-the-limit ${kind} list: ${err.message}`);
      }
    } else {
      log(`  over-the-limit ${kind} list NOT emailed: RESEND_API_KEY is not set`);
    }
  }

  // A blocked day is a recorded skip, not a silent no-op.
  const incompleteReason = () =>
    (touchComplete
      ? `${touchIncomplete.map((g) => g.channel).join(", ")} backfilled per person and complete — ` +
        `set rules.sweepOnBackfilledTexts to act on it`
      : `last-touch incomplete — ${touchIncomplete.map((g) => g.channel).join(", ")} could not be read in bulk`);
  if (!nudgesAllowedToday && !testNudgeAllowed && atRisk.length) {
    actions.skipped.push({
      what: "nudges",
      count: atRisk.length,
      reason: touchUsable ? `day filter "${rules.nudgeDayFilter}"` : incompleteReason(),
    });
  }
  if ((!sweepsAllowedToday || sweepsOnHold) && sweepPopulation.length && only === null) {
    actions.skipped.push({
      what: "sweeps",
      count: sweepPopulation.length,
      reason: sweepsOnHold
        ? `sweeping starts ${rules.sweepsStartOn} — nudges only until then`
        : touchUsable ? `day filter "${rules.sweepDayFilter}"` : incompleteReason(),
    });
  }

  // 6. At Bats — ownership-change tracking.
  //
  // This runs in dry mode too. The ledger is local bookkeeping, not a CRM write,
  // and letting it accrue through the shadow period means there's real history
  // on the day we go live instead of starting from zero.
  const statePath = join(LOG_DIR, "state", "ownership.csv");
  const ledgerPath = join(LOG_DIR, "at-bats.jsonl");

  const sweptIds = new Set(actions.swept.map((s) => s.personId));
  const priorOwnership = loadOwnership(statePath);
  const newAtBats = detectAtBats(priorOwnership, contacts, { sweptIds });
  appendAtBats(ledgerPath, newAtBats);
  saveOwnership(statePath, contacts);
  if (!priorOwnership || priorOwnership.size === 0) {
    log(`  ownership baseline recorded for ${contacts.length} contacts — no at bats from a cold start`);
  } else if (newAtBats.length) {
    log(`  ${newAtBats.length} new at bats recorded`);
  }

  const stageList = await fub.stages().catch(() => []);
  const convertedStageExids = stageList
    .filter((s) => DEFAULT_CONVERTED_STAGES.some((n) => lower(n) === lower(s.name)))
    .map((s) => s.id);

  const contactsById = new Map(contacts.map((c) => [c.id, c]));
  const usersById = new Map(users.map((u) => [u.id, u]));
  const agentStats = summarizeAgents(loadAtBats(ledgerPath), contactsById, {
    convertedStageExids,
    userNames: new Map(users.map((u) => [u.id, u.name])),
  });

  // 7. Per-agent alerts — what tells the AGENT, as opposed to the note on the lead.
  // Email, matching what Battr did: each agent gets their own list. Override
  // with the BATTR_ALERT_CHANNEL repository variable (report_only | fub_task).
  const channel = process.env.BATTR_ALERT_CHANNEL || "email";
  // The lists Battr runs that never act. Counted every night so a wrong rule
  // surfaces as a number, not as silence.
  const reportLists = rules.mode === "lists" ? runReportOnlyLists(contacts, reportOnlyLists(), AUDIT_NOW) : [];
  for (const r of reportLists) {
    const drift = r.observed && r.observed.total ? Math.abs(r.total - r.observed.total) / r.observed.total : 0;
    if (drift > 0.25) {
      log(`  ${r.name}: ${r.total} vs Battr's ${r.observed.total} on ${OBSERVED_DATE} — off by ${Math.round(drift * 100)}%`);
    }
  }

  // The overlap with Battr is the only window in which these numbers can be
  // checked against a known-good system, and it closes when the subscription
  // does. Record tonight's rows while there is still something to compare to.
  // Our rows only — anything attributed to Battr in that file was typed in from
  // its own screen by a person, because an engine inventing them would make the
  // comparison circular.
  const auditedNow = results.filter((r) => r.status !== "excluded").length;
  const comparisonRows = [
    {
      date: today,
      source: "ours",
      listId: 0,
      listName: "⭐️ Team Leads (combined)",
      total: auditedNow,
      compliant: auditedNow - atRisk.length - neglected.length,
      at_risk: atRisk.length,
      neglected: neglected.length,
    },
    ...reportLists.map((r) => ({
      date: today,
      source: "ours",
      listId: r.id,
      listName: r.name,
      total: r.total,
      compliant: r.compliant,
      at_risk: r.at_risk,
      neglected: r.neglected,
    })),
  ];
  try {
    // A single-lead test is not a night: a second "ours" row for today would
    // skew the running record Battr is compared against.
    if (only === null) appendComparisons(COMPARISON_PATH, comparisonRows);
  } catch (err) {
    log(`  could not record tonight's comparison row: ${err.message}`);
  }
  let comparisonDrift = [];
  try {
    comparisonDrift = drift(readComparisons(COMPARISON_PATH));
  } catch (err) {
    log(`  could not read the comparison history: ${err.message}`);
  }

  // Why we flag more than Battr. Report-only: it reads what the run already
  // decided and changes nobody's status.
  let gap = null;
  try {
    const explained = explainAtRisk({
      now: AUDIT_NOW,
      results,
      peopleById,
      automatedAt,
      touchIndex,
      stampKey: fields.atRiskSince || "customBattrAtRiskSince",
    });
    const lastBattr = readComparisons(COMPARISON_PATH)
      .filter((r) => r.source === "battr" && r.listId === 0 && r.at_risk !== null)
      .sort((a, b) => a.date.localeCompare(b.date))
      .pop();
    gap = { ...explained, battrAtRisk: lastBattr?.at_risk ?? null, battrDate: lastBattr?.date ?? null };
  } catch (err) {
    log(`  could not explain the at-risk gap: ${err.message}`);
  }

  // Calls are all the bulk data has; a text or hand-written email back also answers a lead,
  // so every lead that looks unanswered on calls alone is read person by person first.
  const { unanswered } = await confirmUnansweredInbound(results, {
    fub,
    touchIndex,
    sinceIso: since,
    days: rules.unansweredInboundDays,
    maxLookups: rules.maxUnansweredLookups,
    paceMs: rules.verifyPaceMs,
    log,
    textRules: rules,
  });
  if (unanswered.length) log(`  ${unanswered.length} leads reached out with no call, text or email back`);

  // Digests are withheld on an unusable touch signal, for the same reason the
  // actions are. Run 2026-09-04-e1vs would have emailed thirteen agents that
  // their leads were "sweeping" — Quetza Adame that eighteen of hers were going
  // — on a night the engine swept nothing and had already said in its own report
  // that it could not trust the counts. Telling thirty agents their book is
  // being taken, wrongly, is not a smaller mistake than taking it.
  // The agent email lists what the agent has actually been WARNED about. A lead still
  // waiting its turn in the backlog (nudgePlan.held) has had no note and no stamp yet,
  // so it stays out of tonight's email — otherwise the first night would hand Patty a
  // 46-lead list the 10-per-agent limit exists to prevent.
  const digestResults = results.filter(
    (r) => !capHeldIds.has(r.id) && !nudgePlan.heldIds.has(r.id) && !blankNudgePlan.heldIds.has(r.id) && !(isNoContactLead(r) && !sweptIds.has(r.id))
  );
  // Live-stage clients join the agent email from the start date: at risk (nudged tonight or
  // already warned), and past the line ("your manager has been told" — never a pond threat).
  const liveDigestResults = liveOn
    ? liveResults.filter((r) => (r.status === "at_risk" && !liveNudgePlan.heldIds.has(r.id)) || r.status === "neglected")
    : [];
  // Same rule as the team lists: a lead still waiting in the SOI nudge backlog has no
  // note yet, so it stays out of tonight's email. Already-warned and neglected leads
  // are listed (way overdue — these can be swept, unlike team live stages).
  const soiHeldIds = new Set([...soiLiveNudgePlan.heldIds, ...soiNoTimeframeNudgePlan.heldIds]);
  const soiDigestResults = soiResults.filter(
    (r) =>
      !soiHeldIds.has(r.id) &&
      !(isNoContactLead(r) && !sweptIds.has(r.id)) &&
      ((r.status === "at_risk" && !soiHeldIds.has(r.id)) || r.status === "neglected")
  );
  const digests = touchUsable
    ? buildAgentDigests([...digestResults, ...liveDigestResults, ...soiDigestResults], {
        excludeGroupIds: rules.excludeOwnerGroupIds,
        sweepDays: rules.neglectedDays,
        // Always pass the start date and the audit day so the agent email can
        // name each way-overdue lead's actual first sweep night (grace + start
        // date, Tue–Fri). Passing null once sweeping has started made every
        // lead say "the next nightly check", and using the launch date alone
        // named December 1 even when the lead could not move that night.
        sweepsStartOn: rules.sweepsStartOn,
        auditDay: today,
        rules,
        unanswered,
        // Built AFTER the sweep loop, so the digest can tell an agent which
        // leads they can still save from the ones already gone.
        sweptIds,
      })
    : [];

  if (!touchUsable) {
    const wouldHave = buildAgentDigests(results, { excludeGroupIds: rules.excludeOwnerGroupIds, unanswered, sweptIds }).length;
    log(`  ${wouldHave} agent digests WITHHELD — ${incompleteReason()}`);
    actions.skipped.push({ what: "agent alerts", count: wouldHave, reason: incompleteReason() });
  }

  // A single-lead test emails no agent — whatever the digests would have said.
  const alerts = await deliverDigests(only === null ? digests : [], { channel, fub, usersById, dry, log });
  if (digests.length && only === null) log(`  ${digests.length} agent digests (${channel}${dry ? ", dry" : ""})`);

  // 8. report + undo trail
  mkdirSync(LOG_DIR, { recursive: true });
  if (sweepLog.sweeps.length || sweepLog.nudges.length) writeFileSync(join(LOG_DIR, `${runId}.json`), JSON.stringify(sweepLog, null, 2));

  const testBanner =
    only !== null
      ? `> ## 🔬 SINGLE-LEAD LIVE TEST — lead #${only} only\n>\n> ${sweepLog.nudges.length ? `Nudged: ${sweepLog.nudges.map((n) => `${n.name} (#${n.personId}, ${n.owner}, ${n.source || "no source"})`).join("; ")}. Undo: \`node scripts/battr-audit.mjs --undo=${runId}\`` : "Nothing was written to Follow Up Boss."} Everything below is tonight's normal read-only audit; no other lead was touched and no agent was emailed.\n\n`
      : "";
  const apptSet = results.filter((r) => lower(r.stage) === "appointment set");
  const apptSwept = actions.swept.filter((s) => apptSet.some((r) => r.id === s.personId));
  const apptByPond = [...apptSwept.reduce((m, s) => m.set(s.pondName, (m.get(s.pondName) ?? 0) + 1), new Map())].map(([p, n]) => `${p}: ${n}`).join(", ");
  const markdown =
    testBanner +
    buildReport({ runId, dry, population: people.length, results, actions, ponds, agentStats, alerts, unanswered, reportLists, touchIncomplete, unenforceable, comparisonDrift, gap, stageTracking, passedOver, emailBackfill, forcedDry }) +
    "\n\n" +
    renderCommitmentSection({ index: commitments, held: commitmentHeld, enabled: Boolean(rules.holdOnUpcomingCommitment) }) +
    "\n" +
    renderSoiSweepSection({
      soiResults,
      livePlan: actions.soiLiveNudgePlan,
      noTimeframePlan: actions.soiNoTimeframeNudgePlan,
      nudged: actions.soiNudged,
      rules,
    }) +
    "\n" +
    renderLiveStageSection({
      liveOn,
      startOn: liveStartOn,
      liveResults,
      liveNudgePlan,
      liveNudged: actions.liveNudged,
      escalation,
      escalationDelivery,
      appointmentSet: rules.appointmentSetSweeps
        ? {
            atRisk: apptSet.filter((r) => r.status === "at_risk").length,
            neglected: apptSet.filter((r) => r.status === "neglected").length,
            held: apptSet.filter((r) => r.status === "held_upcoming").length,
            swept: apptSwept.length,
            sweptByPond: apptByPond,
            nudgedTonight: (nudgePlan.send ?? []).filter((l) => lower(l.stage) === "appointment set").length,
            sweepEligible: (sweepPlan.send ?? []).filter((l) => lower(l.stage) === "appointment set").length,
          }
        : null,
      dry,
    });
  // A single-lead test sends the one report and no stage emails: those would
  // list every at-risk lead as "held" and bury the one that was tested.
  const stageEmails = only !== null ? [] : buildStageEmails({
    runId,
    dry,
    results,
    actions,
    stage: args.stage,
    nudgesRan: nudgesAllowedToday,
    sweepsRan: sweepsAllowedToday && !sweepsOnHold,
    stampOf: (id) => (fields.atRiskSince ? peopleById.get(id)?.[fields.atRiskSince] : null) || null,
  });
  const reportPath = await deliverReport(markdown, { runId, dry, stageEmails });

  console.log(markdown);
  log(`\n  report → ${reportPath}`);
  log(`  ${fub.reads} reads, ${fub.writes} writes${dry ? " (dry run — no writes issued)" : ""}`);
}

main().catch((err) => {
  console.error(`\nBattr audit failed: ${err.message}`);
  process.exit(1);
});
