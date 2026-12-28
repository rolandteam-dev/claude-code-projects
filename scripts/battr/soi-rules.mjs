/**
 * Company-provided leads owned by SOI agents (Mike: SOI agents only).
 *
 * Team Agents are not classified here. They keep the 10 Dec 2026 live-stage
 * rule (nudge, then escalate to Robby Mendoza, never sweep). Blank-timeframe
 * Nurture / Spoke on a Team Agent is lists 1163 / 1165 (`blankTimeframeSweeps`);
 * "No Plans" on a Team Agent is still not audited.
 *
 * Two clocks, then the normal sweep (warn-first, warning grace, task/appointment
 * hold, Tue–Fri, DNC to Missed Opportunities, age-based ponds, the nightly caps):
 *
 *   Nurture or Spoke with Customer, timeframe blank or "No Plans",
 *   and B - Warm 3-6 Months and Renter - future buyer (any timeframe)
 *     at risk after more than 30 quiet days, neglected after more than 33 and already warned.
 *   Sphere, Commercial, Referred Out, Bad Number, Recruiting and Closed are not in either clock.
 *   Met with Customer, Showing Homes, Submitting Offers, Listing Agreement,
 *   Active Listing, Under Contract
 *     at risk after more than 7 quiet days, neglected after more than 10 and already warned.
 *   Closed stays report-only.
 *
 * Nothing here talks to Follow Up Boss. The audit nudges these on their own
 * batches so a few hundred no-timeframe leads cannot trip the team nudge ceiling.
 */
import { classifyForList, passesCombinedExclusions, isExemptAgent, daysBetween, ptDate } from "./classify.mjs";
import { isSoiAgent } from "./caps.mjs";
import { isSourceAudited } from "./sources.mjs";

const contact = (field, operator, value, extra = {}) => ({ object: "battr.contact", field, operator, value, ...extra });
const daysSince = (field, operator, value) =>
  contact(field, operator, value, { transform: { type: "days_since" }, value_data_type: "int" });

const LAST_COMM = "custom_fields.fub.system_lastCommunication";
const AT_RISK_SINCE = "custom_fields.fub.customBattrAtRiskSince";
const TIMEFRAME = "custom_fields.fub.system_timeframe";
const notInAPond = contact("crm_pond_id", "=", null, { value_data_type: "int" });

/** Not a member of the combined list, on either profile. */
export const SOI_NO_TIMEFRAME_LIST_ID = 1180;
export const SOI_LIVE_LIST_ID = 1181;

/**
 * Last Pacific audit day the one-time SOI cleanup still acts (inclusive).
 * An env override wins (previews and the self-test). "null" turns it off.
 * A missing date is off: this cleanup is not a standing rule.
 */
export function soiCleanupUntil(rules, env = process.env) {
  const o = env?.BATTR_SOI_CLEANUP_UNTIL;
  if (o !== undefined && o !== "") return o === "null" ? null : String(o).slice(0, 10);
  const configured = rules?.soiCleanupUntil;
  return configured ? String(configured).slice(0, 10) : null;
}

/** True on audit days on or before `soiCleanupUntil`. */
export function soiCleanupOn(rules, auditDayYmd, env = process.env) {
  const until = soiCleanupUntil(rules, env);
  if (!until) return false;
  const day = String(auditDayYmd ?? "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && day <= until;
}

const clockList = ({ id, name, who, atRiskDays, neglectedDays }) => ({
  id,
  name,
  audit_type: "contact_list",
  is_active: true,
  list_filters: { groups: who },
  at_risk_filters: { groups: [[daysSince(LAST_COMM, ">", atRiskDays)]] },
  neglected_filters: {
    groups: [[daysSince(LAST_COMM, ">", neglectedDays), contact(AT_RISK_SINCE, "!=", null, { value_data_type: "text" })]],
  },
});

/**
 * The 30/33 clock. Nurture / Spoke only when the timeframe is blank or "No Plans".
 * `alsoStages` (B - Warm 3-6 Months, Renter - future buyer) match on stage alone.
 * Sphere, Commercial, Referred Out, Bad Number, Recruiting and Closed are not in
 * either set. Null when the rule is unset.
 */
export function soiNoTimeframeList(rules) {
  const cfg = rules?.soiNoTimeframe;
  if (!cfg?.stages?.length || !Number.isFinite(cfg.atRiskDays) || !Number.isFinite(cfg.neglectedDays)) return null;
  const stage = contact("stage_name", "IS ANY OF", cfg.stages, { value_data_type: "text" });
  const who = [
    [stage, contact(TIMEFRAME, "=", null, { value_data_type: "text" }), notInAPond],
    [stage, contact(TIMEFRAME, "IS ANY OF", ["No Plans"], { value_data_type: "text" }), notInAPond],
  ];
  if (cfg.alsoStages?.length) {
    who.push([contact("stage_name", "IS ANY OF", cfg.alsoStages, { value_data_type: "text" }), notInAPond]);
  }
  return clockList({
    id: SOI_NO_TIMEFRAME_LIST_ID,
    name: "SOI — 30/33 (no timeframe and long stages)",
    atRiskDays: cfg.atRiskDays,
    neglectedDays: cfg.neglectedDays,
    who,
  });
}

/** The six live stages, one clock. Closed is not in the stage list. Null when the rule is unset. */
export function soiLiveList(rules) {
  const cfg = rules?.soiLiveStages;
  if (!cfg?.stages?.length || !Number.isFinite(cfg.atRiskDays) || !Number.isFinite(cfg.neglectedDays)) return null;
  return clockList({
    id: SOI_LIVE_LIST_ID,
    name: "SOI — live stages",
    atRiskDays: cfg.atRiskDays,
    neglectedDays: cfg.neglectedDays,
    who: [[contact("stage_name", "IS ANY OF", cfg.stages, { value_data_type: "text" }), notInAPond]],
  });
}

const daysQuiet = (contactRow, now) => {
  const from = contactRow.last_communication_at || contactRow.crm_created_at;
  if (!from || Number.isNaN(new Date(from).getTime())) return undefined;
  return Math.max(0, daysBetween(from, now));
};

/**
 * Company-provided leads owned by an SOI agent, one record each, marked
 * `soiSweep: true` (not `liveStage`, so they are swept rather than escalated).
 * Same exclusions as the team lists. Contacts already in the combined list
 * (skipIds) are skipped so a lead is never on two action paths.
 */
export function classifySoiCompanyLeads(contacts, rules, now, { combined, skipIds = new Set(), auditDay, env } = {}) {
  const day = auditDay || ptDate(new Date(now));
  if (!soiCleanupOn(rules, day, env)) return [];
  const built = [
    { list: soiNoTimeframeList(rules), kind: "no-timeframe", clock: rules?.soiNoTimeframe },
    { list: soiLiveList(rules), kind: "live", clock: rules?.soiLiveStages },
  ].filter((x) => x.list);
  const out = [];
  for (const row of contacts) {
    if (skipIds.has(row.id)) continue;
    if (!isSoiAgent(row.owner_name, rules)) continue;
    for (const { list, kind, clock } of built) {
      const status = classifyForList(row, list, now);
      if (status === null) continue;
      const record = {
        contact: row,
        id: row.id,
        name: row.full_name,
        owner: row.owner_name,
        ownerId: row.owner_user_id,
        source: row.source_normalized,
        stage: row.stage_name,
        tags: row.tags_array,
        daysSinceTouch: daysQuiet(row, now),
        status,
        source_list_ids: [list.id],
        soiSweep: true,
        soiKind: kind,
        soiList: list.name,
        liveClock: { atRiskDays: clock.atRiskDays, neglectedDays: clock.neglectedDays },
      };
      if (combined && !passesCombinedExclusions(row, combined, now)) out.push({ ...record, status: "excluded", reason: "excluded by bucket/group" });
      else if (isExemptAgent(record.owner, rules)) out.push({ ...record, status: "excluded", reason: `exempt agent (${record.owner})` });
      else if (!isSourceAudited(record.source)) out.push({ ...record, status: "excluded", reason: `protected source (${record.source || "none"})` });
      else out.push(record);
      break;
    }
  }
  return out;
}

/** The report section. Ids and agents, not a second copy of the agent email. */
export function renderSoiSweepSection({
  soiResults = [],
  livePlan = null,
  noTimeframePlan = null,
  nudged = [],
  rules,
} = {}) {
  const lines = ["## SOI agents — company leads (nudge, then sweep)", ""];
  lines.push(
    "Company-provided leads assigned to an SOI agent. Team Agents are not in this section: their live stages are still nudge-and-escalate. Blank-timeframe Nurture / Spoke on a Team Agent is lists 1163 / 1165.",
    ""
  );
  const nt = rules?.soiNoTimeframe;
  const live = rules?.soiLiveStages;
  lines.push(
    `30/33 clock — Nurture or Spoke with Customer with a blank or "No Plans" timeframe, plus ${(nt?.alsoStages ?? []).join(", ") || "no other stages"} (any timeframe): at risk after more than ${nt?.atRiskDays ?? "?"} quiet days, sweepable after more than ${nt?.neglectedDays ?? "?"} and already warned. Sphere, Commercial, Referred Out, Bad Number, Recruiting and Closed are not on this clock.`,
    `Live stages (${(live?.stages ?? []).join(", ") || "—"}): at risk after more than ${live?.atRiskDays ?? "?"} quiet days, sweepable after more than ${live?.neglectedDays ?? "?"} and already warned. Closed is not included.`,
    `One-time cleanup, active through ${rules?.soiCleanupUntil ?? "—"} (that Pacific audit day included). After it, these leads are not nudged or swept. Every eligible lead is warned in the same run, and every lead past the grace is swept on the next Tuesday–Friday inside the window. Team nightly caps do not apply and are not used up.`,
    "Safety rules still apply: the warn-first stamp, 3 days after the warning, an upcoming task or appointment holds the lead, sweeps run Tuesday–Friday only, DNC goes to Missed Opportunities, and every other lead follows the age ponds.",
    ""
  );
  const kinds = [
    ["no-timeframe", "30/33 clock", noTimeframePlan],
    ["live", "Live stages", livePlan],
  ];
  for (const [kind, label, plan] of kinds) {
    const rows = soiResults.filter((r) => r.soiKind === kind);
    const n = (status) => rows.filter((r) => r.status === status).length;
    lines.push(
      `**${label}:** ${n("compliant")} compliant, ${n("at_risk")} at risk, ${n("neglected")} neglected, ${n("held_upcoming")} held by an upcoming task/appointment, ${n("unverified")} unverified, ${n("excluded")} excluded.`
    );
    if (plan) {
      lines.push(
        `Nudges: ${nudged.filter((l) => l.soiKind === kind).length} sent tonight of ${plan.total} at risk and not yet warned${plan.held.length ? `; ${plan.held.length} held` : ""}. Every eligible lead is warned in this run.`
      );
    }
    lines.push("");
  }
  const actionable = soiResults.filter((r) => r.status === "at_risk" || r.status === "neglected");
  if (actionable.length) {
    lines.push("| FUB id | Kind | Stage | Agent | Days quiet | Status |", "| --- | --- | --- | --- | ---: | --- |");
    for (const r of actionable.slice(0, 200)) {
      lines.push(`| ${r.id} | ${r.soiKind} | ${r.stage || "—"} | ${r.owner || "unassigned"} | ${r.daysSinceTouch ?? "?"} | ${r.status} |`);
    }
    if (actionable.length > 200) lines.push("", `(${actionable.length - 200} more)`);
    lines.push("");
  }
  return lines.join("\n");
}
