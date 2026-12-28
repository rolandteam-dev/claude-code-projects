/**
 * Live-stage clients (Mike, 10 Dec 2026).
 *
 *   "I also fear that a lead will be left in met with or appointment set, and still
 *    neglected. Like an agent meets a buyer at a property and then just stops
 *    following up with them."
 *
 * The stages in rules.escalationStages (Met with Customer, Showing Homes, Submitting
 * Offers, Listing Agreement, Active Listing, Under Contract) are NEVER swept for
 * Team Agents and anyone who is not an SOI agent. Each of those runs on its own
 * clock. Company-provided leads in the same stages owned by an SOI agent are not
 * classified here — soi-rules.mjs nudges them at 7 days and sweeps them at 10.
 *
 *   at risk   → the assigned agent gets the usual note and digest line (nudge);
 *   neglected → (past the second number AND already warned) the lead goes on one
 *               nightly escalation digest to rules.escalateTo, grouped by stage.
 *
 * Appointment Set is NOT here while rules.appointmentSetSweeps is on: it then joins
 * the team lists and is swept like them. With the switch off it is classified here,
 * nudge-only, and escalated only if rules.appointmentSetEscalates is on.
 *
 * Nothing here talks to Follow Up Boss or sends anything; the audit does that.
 */
import { classifyForList, passesCombinedExclusions, isExemptAgent, daysBetween, ptDate } from "./classify.mjs";
import { livePipelineList, APPOINTMENT_SET_LIST_ID, BLANK_TIMEFRAME_LIST_IDS, listById } from "./lists.mjs";
import { isSourceAudited } from "./sources.mjs";
import { isSoiAgent } from "./caps.mjs";
import { escapeHtml, fubPersonUrl } from "./battr-emails.mjs";

const lower = (s) => String(s ?? "").trim().toLowerCase();

/** Has the live-stage start date arrived for this audit day? An env override wins (previews, self-test). */
export function liveStageStartOn(rules, env = process.env) {
  const o = env?.BATTR_LIVE_STAGE_ACTIONS_START_ON;
  if (o !== undefined && o !== "") return o === "null" ? null : o;
  return rules?.liveStageActionsStartOn ?? null;
}
export function liveStageActionsOn(rules, auditDayYmd, env = process.env) {
  const start = liveStageStartOn(rules, env);
  return !start || String(auditDayYmd).slice(0, 10) >= start;
}

/**
 * Extra member lists the combined list takes tonight, without switching on the
 * whole "extended" profile:
 *   Appointment Set (1160) when it sweeps and the live-stage start date has come;
 *   blank-timeframe Nurture (1163) and Spoke with Customer (1165) when
 *   rules.blankTimeframeSweeps is on.
 */
export function extraMemberIds(rules, liveOn) {
  const extra = [];
  if (liveOn && rules?.appointmentSetSweeps) extra.push(APPOINTMENT_SET_LIST_ID);
  if (rules?.blankTimeframeSweeps) extra.push(...BLANK_TIMEFRAME_LIST_IDS);
  return extra;
}

/** The nudge-and-escalate stages, as list definitions. Appointment Set joins when it is not swept. */
export function liveStageLists(rules) {
  const stages = [...(rules?.escalationStages ?? [])];
  if (!rules?.appointmentSetSweeps) {
    const appt = listById(APPOINTMENT_SET_LIST_ID);
    const days = (set) => Number(set?.groups?.[0]?.[0]?.value);
    stages.push({ stage: "Appointment Set", atRiskDays: days(appt?.at_risk_filters) || 4, neglectedDays: days(appt?.neglected_filters) || 7, escalates: Boolean(rules?.appointmentSetEscalates) });
  }
  return stages.map((s, i) => ({
    ...livePipelineList({ id: 1170 + i, name: `🧭 ${s.stage}`, stage: s.stage, atRiskDays: s.atRiskDays, neglectedDays: s.neglectedDays }),
    live: { stage: s.stage, atRiskDays: s.atRiskDays, neglectedDays: s.neglectedDays, escalates: s.escalates ?? true },
  }));
}

const daysQuiet = (contact, now) => {
  const from = contact.last_communication_at || contact.crm_created_at;
  if (!from || Number.isNaN(new Date(from).getTime())) return undefined;
  return Math.max(0, daysBetween(from, now));
};

/**
 * One record per contact in a live stage, shaped like runCombinedList's records and
 * marked liveStage: true. Same exclusions as the team lists (lead bucket, paused
 * owner group, exempt agents, never-swept sources), reported as "excluded".
 * Contacts already in the combined list (skipIds) are skipped.
 */
export function classifyLiveStages(contacts, rules, now, { combined, skipIds = new Set() } = {}) {
  const out = [];
  const listsHere = liveStageLists(rules);
  const soiSweptStages = new Set((rules?.soiLiveStages?.stages ?? []).map(lower));
  for (const contact of contacts) {
    if (skipIds.has(contact.id)) continue;
    for (const list of listsHere) {
      // SOI company leads in these stages are swept on the 7/10 clock (soi-rules.mjs).
      // Appointment Set is not in that set, so it stays on whatever path the switch selects.
      if (soiSweptStages.has(lower(list.live?.stage)) && isSoiAgent(contact.owner_name, rules)) continue;
      const status = classifyForList(contact, list, now);
      if (status === null) continue;
      const record = {
        contact,
        id: contact.id,
        name: contact.full_name,
        owner: contact.owner_name,
        ownerId: contact.owner_user_id,
        source: contact.source_normalized,
        stage: contact.stage_name,
        tags: contact.tags_array,
        daysSinceTouch: daysQuiet(contact, now),
        status,
        source_list_ids: [list.id],
        liveStage: true,
        liveList: list.name,
        liveClock: list.live,
      };
      if (combined && !passesCombinedExclusions(contact, combined, now)) out.push({ ...record, status: "excluded", reason: "excluded by bucket/group" });
      else if (isExemptAgent(record.owner, rules)) out.push({ ...record, status: "excluded", reason: `exempt agent (${record.owner})` });
      else if (!isSourceAudited(record.source)) out.push({ ...record, status: "excluded", reason: `protected source (${record.source || "none"})` });
      else out.push(record);
      break; // stages are disjoint
    }
  }
  return out;
}

/** Days past the at-risk line — the "most overdue first" rank for live-stage leads. */
export const liveOverdue = (r) => (r.daysSinceTouch ?? 0) - (r.liveClock?.atRiskDays ?? 0);

/**
 * Tonight's live-stage nudges: most overdue first, at most `batch`, and the
 * per-agent limit SHARED with the team-list nudges already planned (mainSend).
 */
export function planLiveNudges(queue, { mainSend = [], perAgent = 10, batch = 25, agentOf = (l) => l.owner ?? "(unassigned)" } = {}) {
  const used = new Map();
  for (const l of mainSend) used.set(agentOf(l), (used.get(agentOf(l)) ?? 0) + 1);
  const ordered = [...queue].sort((a, b) => liveOverdue(b) - liveOverdue(a) || (b.daysSinceTouch ?? 0) - (a.daysSinceTouch ?? 0));
  const send = [];
  const held = [];
  for (const item of ordered) {
    const agent = agentOf(item);
    const n = used.get(agent) ?? 0;
    if (n >= perAgent) held.push({ ...item, holdReason: `${agent} already has ${perAgent} nudges tonight (per-agent limit, shared with team-list nudges)` });
    else if (send.length >= batch) held.push({ ...item, holdReason: `waiting its turn: live-stage nudges go out ${batch} a night, most overdue first` });
    else {
      send.push(item);
      used.set(agent, n + 1);
    }
  }
  return { total: ordered.length, send, sendIds: new Set(send.map((l) => l.id)), held, heldIds: new Set(held.map((l) => l.id)) };
}

/** Does this record belong on the escalation digest? Neglected, and its stage escalates. */
export function escalates(record, rules) {
  if (record.status !== "neglected") return false;
  if (record.liveStage) return record.liveClock?.escalates !== false;
  // Appointment Set swept with the team lists: only when its switch is on.
  return Boolean(rules?.appointmentSetEscalates) && lower(record.stage) === "appointment set";
}

/**
 * The escalation digest: every stage's count, and the most overdue
 * rules.maxEscalationDigestRows leads, grouped by stage.
 */
export function buildEscalationDigest(records, rules, { auditDay } = {}) {
  const order = [...(rules?.escalationStages ?? []).map((s) => s.stage), "Appointment Set"];
  const byStage = new Map();
  for (const r of records) {
    const k = r.stage || "(no stage)";
    if (!byStage.has(k)) byStage.set(k, []);
    byStage.get(k).push(r);
  }
  const max = rules?.maxEscalationDigestRows ?? 50;
  const ranked = [...records].sort((a, b) => (b.daysSinceTouch ?? 0) - (a.daysSinceTouch ?? 0));
  const shownIds = new Set(ranked.slice(0, max).map((r) => r.id));
  const stages = [...byStage.entries()]
    .sort((a, b) => {
      const ia = order.indexOf(a[0]);
      const ib = order.indexOf(b[0]);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    })
    .map(([stage, rows]) => ({
      stage,
      total: rows.length,
      shown: rows.filter((r) => shownIds.has(r.id)).sort((a, b) => (b.daysSinceTouch ?? 0) - (a.daysSinceTouch ?? 0)),
    }));
  return { to: rules?.escalateTo ?? null, auditDay, total: records.length, shownCount: shownIds.size, max, stages };
}

const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;

export function escalationSubject(digest) {
  return `${plural(digest.total, "client")} with no agent contact past the line — ${digest.auditDay ?? ""}`.trim();
}

const rowText = (r) =>
  `  • ${r.name} (FUB #${r.id}) — ${r.owner || "unassigned"}, ${r.daysSinceTouch ?? "?"} days quiet${r.source ? `, ${r.source}` : ""} — ${fubPersonUrl(r.id)}`;

export function renderEscalationText(digest) {
  const who = String(digest.to?.name ?? "").split(/\s+/)[0] || "there";
  const parts = [
    `Hi ${who},`,
    "",
    "These clients are in a live stage and their agent has not called, texted or emailed them past the stage's follow-up line, after being warned. They are never moved to a pond. Please check in with the agent.",
    "",
    ...digest.stages.map((s) => `${s.stage}: ${s.total}`),
    "",
  ];
  if (digest.total > digest.shownCount) parts.push(`The ${digest.shownCount} most overdue are listed below (of ${digest.total}).`, "");
  for (const s of digest.stages) {
    if (!s.shown.length) continue;
    parts.push(`${s.stage.toUpperCase()} (${s.total}${s.shown.length < s.total ? `, ${s.shown.length} shown` : ""})`, ...s.shown.map(rowText), "");
  }
  parts.push("A call, text or hand-written email logged on the lead clears it. A task due today or later, or an upcoming appointment, also takes it off this list.");
  return parts.join("\n");
}

export function renderEscalationHtml(digest) {
  const who = String(digest.to?.name ?? "").split(/\s+/)[0] || "there";
  const row = (r) =>
    `<li><a href="${escapeHtml(fubPersonUrl(r.id))}">${escapeHtml(r.name)}</a> (FUB #${escapeHtml(r.id)}) — ${escapeHtml(r.owner || "unassigned")}, ${escapeHtml(r.daysSinceTouch ?? "?")} days quiet${r.source ? `, <em>${escapeHtml(r.source)}</em>` : ""}</li>`;
  return [
    `<p>Hi ${escapeHtml(who)},</p>`,
    "<p>These clients are in a live stage and their agent has not called, texted or emailed them past the stage's follow-up line, after being warned. They are never moved to a pond. Please check in with the agent.</p>",
    `<p>${digest.stages.map((s) => `${escapeHtml(s.stage)}: <strong>${s.total}</strong>`).join(" · ")}</p>`,
    digest.total > digest.shownCount ? `<p>The ${digest.shownCount} most overdue are listed below (of ${digest.total}).</p>` : "",
    ...digest.stages.filter((s) => s.shown.length).map((s) => `<h3>${escapeHtml(s.stage)} (${s.total})</h3><ul>${s.shown.map(row).join("")}</ul>`),
    "<p style=\"color:#666\">A call, text or hand-written email logged on the lead clears it. A task due today or later, or an upcoming appointment, also takes it off this list.</p>",
  ].join("");
}

/**
 * The report section (committed to the repo): counts, and FUB ids rather than names.
 */
export function renderLiveStageSection({ liveOn, startOn, liveResults = [], liveNudgePlan = null, liveNudged = [], escalation = null, escalationDelivery = null, appointmentSet = null, dry }) {
  const lines = ["## Live-stage clients — nudge and escalate, never swept (Mike, 10 Dec 2026)", ""];
  lines.push(
    liveOn
      ? `Live-stage actions are ON (since ${startOn ?? "—"}).`
      : `**Preview only** — live-stage nudges, escalations and Appointment Set sweeps start on the audit day ${startOn}. Nothing below was acted on.`,
    ""
  );
  const stages = new Map();
  for (const r of liveResults) {
    const k = r.stage || "(no stage)";
    if (!stages.has(k)) stages.set(k, { compliant: 0, at_risk: 0, neglected: 0, held_upcoming: 0, unverified: 0, excluded: 0, clock: r.liveClock });
    const s = stages.get(k);
    s[r.status] = (s[r.status] ?? 0) + 1;
  }
  lines.push("| Stage | Clock (at risk / escalate) | Compliant | At risk | Neglected (escalate) | Held: upcoming task/appt | Unverified | Excluded |", "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const [stage, s] of stages) {
    lines.push(`| ${stage} | >${s.clock?.atRiskDays ?? "?"}d / >${s.clock?.neglectedDays ?? "?"}d + warned | ${s.compliant} | ${s.at_risk} | ${s.neglected} | ${s.held_upcoming} | ${s.unverified} | ${s.excluded} |`);
  }
  lines.push("");
  // Who owns them: at risk (nudge) and past the line (escalate), per agent, every live stage.
  const byAgent = new Map();
  for (const r of liveResults) {
    if (r.status !== "at_risk" && r.status !== "neglected") continue;
    const k = r.owner || "(unassigned)";
    if (!byAgent.has(k)) byAgent.set(k, { at_risk: 0, neglected: 0, stages: new Map() });
    const a = byAgent.get(k);
    a[r.status]++;
    a.stages.set(r.stage, (a.stages.get(r.stage) ?? 0) + 1);
  }
  if (byAgent.size) {
    lines.push("| Agent | At risk | Past the line | By stage |", "| --- | ---: | ---: | --- |");
    for (const [agent, a] of [...byAgent].sort((x, y) => y[1].at_risk + y[1].neglected - (x[1].at_risk + x[1].neglected))) {
      lines.push(`| ${agent} | ${a.at_risk} | ${a.neglected} | ${[...a.stages].map(([s, n]) => `${s} ${n}`).join(", ")} |`);
    }
    lines.push("");
  }
  if (liveNudgePlan) {
    const verb = liveOn && !dry ? "nudged" : "would be nudged";
    lines.push(`**Agent nudges:** ${liveOn ? liveNudged.length : liveNudgePlan.send.length} ${verb} tonight of ${liveNudgePlan.total} at risk and not yet warned; ${liveNudgePlan.held.length} wait their turn (batch and shared 10-per-agent limit).`);
    const byStage = new Map();
    for (const l of liveNudgePlan.send) byStage.set(l.stage, (byStage.get(l.stage) ?? 0) + 1);
    if (byStage.size) lines.push("", ...[...byStage].map(([k, n]) => `- ${k}: ${n}`));
    lines.push("");
  }
  if (escalation) {
    const to = escalation.to?.name ?? "the escalation contact";
    const state = !liveOn ? "would go" : escalationDelivery?.sent ? "went" : `was not sent (${escalationDelivery?.reason ?? "dry run"})`;
    lines.push(`**Escalation digest to ${to}:** ${escalation.total} lead(s) ${state === "went" || state === "would go" ? `${state} on tonight's digest` : `— digest ${state}`}.`);
    if (escalation.total) {
      lines.push("", "| Stage | Leads |", "| --- | ---: |", ...escalation.stages.map((s) => `| ${s.stage} | ${s.total} |`), "");
      lines.push("| FUB id | Stage | Agent | Days quiet | Source |", "| --- | --- | --- | ---: | --- |");
      for (const s of escalation.stages) for (const r of s.shown) lines.push(`| ${r.id} | ${s.stage} | ${r.owner || "unassigned"} | ${r.daysSinceTouch ?? "?"} | ${r.source || "—"} |`);
      if (escalation.total > escalation.shownCount) lines.push("", `(${escalation.total - escalation.shownCount} more not listed; the digest shows the ${escalation.shownCount} most overdue.)`);
    }
    lines.push("");
  }
  if (appointmentSet) {
    lines.push(`**Appointment Set (swept like the team lists, 4 / 7):** ${appointmentSet.atRisk} at risk, ${appointmentSet.neglected} neglected, ${appointmentSet.held} held by an upcoming task/appointment; ${appointmentSet.nudgedTonight ?? 0} in tonight's team-list nudge batch, ${appointmentSet.sweepEligible ?? 0} in tonight's sweep batch; ${appointmentSet.swept} swept tonight${appointmentSet.sweptByPond ? ` (${appointmentSet.sweptByPond})` : ""}.`, "");
  }
  return lines.join("\n");
}

/** The report section for the upcoming task / appointment hold: counts by list, then ids. */
export function renderCommitmentSection({ index, held = [], enabled = true }) {
  const lines = ["## Held: upcoming task or appointment (Mike, 10 Dec 2026)", ""];
  if (!enabled) return lines.concat(["Off (rules.holdOnUpcomingCommitment).", ""]).join("\n");
  if (index?.failed) lines.push(`**The task/appointment read FAILED (${index.failed}).** Every lead that would have been nudged, swept or escalated is held tonight.`, "");
  else if (index) lines.push(`${index.tasksRead} open task(s) and ${index.appointmentsRead} appointment(s) read; ${index.byPerson.size} lead(s) have a task due or an appointment on ${index.todayYmd} or later. Overdue tasks, past appointments and completed tasks do not count.`, "");
  if (!held.length) return lines.concat(["No at-risk or neglected lead was held for this tonight.", ""]).join("\n");
  const byList = new Map();
  for (const r of held) {
    const k = r.heldList || "(list)";
    if (!byList.has(k)) byList.set(k, { atRisk: 0, neglected: 0, task: 0, appointment: 0, failed: 0 });
    const s = byList.get(k);
    if (r.wasStatus === "neglected") s.neglected++;
    else s.atRisk++;
    if (r.holdKind === "task") s.task++;
    else if (r.holdKind === "appointment") s.appointment++;
    else s.failed++;
  }
  lines.push(`${held.length} lead(s) held — not nudged, swept or escalated tonight:`, "", "| List | Would be at risk | Would be neglected | By task | By appointment | Lookup failed |", "| --- | ---: | ---: | ---: | ---: | ---: |");
  for (const [k, s] of byList) lines.push(`| ${k} | ${s.atRisk} | ${s.neglected} | ${s.task} | ${s.appointment} | ${s.failed} |`);
  lines.push("", "| FUB id | List | Agent | Was | Why |", "| --- | --- | --- | --- | --- |");
  for (const r of held.slice(0, 200)) lines.push(`| ${r.id} | ${r.heldList} | ${r.owner || "unassigned"} | ${r.wasStatus} | ${r.holdReason} |`);
  if (held.length > 200) lines.push("", `(${held.length - 200} more)`);
  lines.push("");
  return lines.join("\n");
}

export { ptDate };
