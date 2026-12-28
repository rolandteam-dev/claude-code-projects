/**
 * Per-agent alert digests.
 *
 * The nudge note lands on the lead; this is what tells the AGENT. Without it the
 * first an agent hears about a neglected lead is when it disappears from their
 * pipeline, which is how a sweep automation loses a team's trust.
 *
 * Mirrors the live `aida_actions_audit_alert`: send when an agent has anything
 * non-compliant, addressed to the agent, led by the admin message.
 */
import { formatRate } from "./atbats.mjs";
import { sendMail, mailConfigured } from "./email.mjs";
import { ptDate } from "./classify.mjs";
import { earliestSweepDate, dncSweepPondName } from "./sweep-gates.mjs";

export const ADMIN_MESSAGE =
  "These leads have gone too long without a call, text or email from you. Please reach out to each one today.";

/**
 * Group this run's non-compliant records by owning agent.
 *
 * `sendWhen: 'any_non_compliant'` (the live setting) skips agents with a clean
 * board — an empty digest is noise that trains people to ignore the real ones.
 */
export function buildAgentDigests(
  results,
  { sendWhen = "any_non_compliant", excludeGroupIds = [], sweepDays, sweptIds = new Set(), unanswered = [], sweepsStartOn = null, auditDay = null, rules: digestRules = null } = {}
) {
  const byAgent = new Map();
  const excluded = new Set(excludeGroupIds.map(Number));
  const gone = sweptIds instanceof Set ? sweptIds : new Set(sweptIds ?? []);

  const blank = (record) => ({
    agentId: record.ownerId,
    agent: record.owner || `User ${record.ownerId}`,
    atRisk: [],
    neglected: [],
    swept: [],
    unanswered: [],
    escalated: [],
  });

  const admit = (record) => {
    if (!record.ownerId) return null;
    const groups = record.contact?.owner_group_ids ?? [];
    if (groups.some((g) => excluded.has(Number(g)))) return null;
    const row = byAgent.get(record.ownerId) ?? blank(record);
    byAgent.set(record.ownerId, row);
    return row;
  };

  for (const record of results) {
    if (record.status !== "at_risk" && record.status !== "neglected") continue;
    const row = admit(record);
    if (!row) continue;

    // Live-stage clients (Mike, 10 Dec 2026) are never swept: at risk is a normal "reach
    // out" line, past the line is "your manager has been told" — never a pond warning.
    if (record.liveStage) {
      (record.status === "neglected" ? row.escalated : row.atRisk).push(record);
      continue;
    }

    // Three buckets, not two. A lead already moved tonight must never be listed
    // as "reach out today to keep this" — the agent would call a lead they no
    // longer own, and the next alert they get is one they don't read.
    // A DNC-exempt lead (only when rules.dncSweepsToPond is off) is never moved,
    // so it is listed as at risk — "way overdue … will be moved" would be untrue.
    // DNC leads routed to Missed Opportunities (dncToPond) are listed as way overdue.
    if (record.status === "at_risk" || (record.dncExempt && !record.dncToPond && !gone.has(record.id))) row.atRisk.push(record);
    else if (gone.has(record.id)) row.swept.push(record);
    else row.neglected.push(record);
  }

  // A lead who called and got no call back is compliant on the clock and still
  // the most urgent thing on the agent's board. It goes at the top of their
  // email, and it is enough on its own to earn them one.
  //
  // Each lead is listed ONCE. "Way overdue" and "moved tonight" win (they carry the
  // pond warning / the record of the move); otherwise the call-back section wins over
  // "at risk".
  for (const record of unanswered) {
    const row = admit(record);
    if (!row) continue;
    if (row.neglected.some((r) => r.id === record.id) || row.swept.some((r) => r.id === record.id) || row.escalated.some((r) => r.id === record.id)) continue;
    row.atRisk = row.atRisk.filter((r) => r.id !== record.id);
    row.unanswered.push(record);
  }

  const digests = [...byAgent.values()];
  const total = (d) => d.atRisk.length + d.neglected.length + d.swept.length + d.unanswered.length + d.escalated.length;
  const finish = (d) => ({
    ...d,
    sweepDays,
    sweepsStartOn,
    escalateToName: digestRules?.escalateTo?.name ?? null,
    auditDay: dayOf(auditDay),
    neglected: d.neglected.map((r) => {
      const sweepOn = earliestSweepDate(r, stampOf(r), digestRules, { auditDay, sweepsStartOn });
      const pondName = dncSweepPondName(r, digestRules);
      return { ...r, ...(sweepOn ? { sweepOn } : {}), ...(pondName ? { pondName } : {}) };
    }),
    atRisk: d.atRisk.map((r) => {
      if (r.liveStage) return r; // never swept: no pond name
      const pondName = dncSweepPondName(r, digestRules);
      return pondName ? { ...r, pondName } : r;
    }),
  });
  if (sendWhen === "any_non_compliant") {
    return digests.filter((d) => total(d) > 0).map(finish);
  }
  return digests.map(finish);
}

const stampOf = (r) =>
  r?.atRiskSince ?? r?.contact?.custom_fields?.fub?.customBattrAtRiskSince ?? null;

const dayOf = (d) => {
  if (!d) return null;
  if (typeof d === "string") {
    const s = d.slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
  }
  if (d instanceof Date && !Number.isNaN(d.getTime())) return ptDate(d);
  return null;
};

/** A YYYY-MM-DD as "Tue, Dec 1" — the form agents already see in these emails. */
export function formatNight(ymd) {
  return new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-US", {
    weekday: "short", month: "short", day: "numeric", timeZone: "UTC",
  });
}

const sweepDatesOf = (digest) =>
  [...new Set((digest.neglected ?? []).map((r) => r.sweepOn).filter(Boolean))];

const mixedSweepDates = (digest) => sweepDatesOf(digest).length > 1;

/**
 * When leads in the "way overdue" section actually leave the agent, in plain words.
 * The night named is each lead's first sweep night (warning + grace, not before
 * sweepsStartOn, Tue–Fri only) — never the launch date just because it is the
 * launch date. Sweeping can be paused; the agent must never be told their leads
 * go tonight when they do not, nor that nothing will ever happen.
 */
const pondDestinationsOf = (digest) =>
  [...new Set((digest.neglected ?? []).map((r) => r.pondName || "the team pond"))];

const mixedPonds = (digest) => pondDestinationsOf(digest).length > 1;

/** "Missed Opportunities" when every way-overdue lead in this email goes there; otherwise "the team pond". */
export function pondDestination(digest) {
  const ponds = pondDestinationsOf(digest);
  return ponds.length === 1 ? ponds[0] : "the pond named next to each lead";
}

export function pondSentence(digest) {
  const dest = pondDestination(digest);
  if (digest.sweepsStartOn && digest.sweepsStartOn > "2026-12-31") {
    return `Nothing is being moved out of your name right now. These are the leads that will be moved to ${dest} first once that starts, and you will be told the date before it does.`;
  }
  const dates = sweepDatesOf(digest);
  if (dates.length === 1) {
    return `If you do not contact these, they will be moved out of your name to ${dest} on the night of ${formatNight(dates[0])}.`;
  }
  if (dates.length > 1) {
    return `If you do not contact these, they will be moved out of your name to ${dest} on the night shown next to each lead.`;
  }
  if (!digest.sweepsStartOn) {
    return `If you do not contact these, they will be moved out of your name to ${dest} at the next nightly check.`;
  }
  return `If you do not contact these, they will be moved out of your name to ${dest} on the night of ${formatNight(digest.sweepsStartOn)}.`;
}

/**
 * The heads-up every agent gets until sweeping starts: the launch date, in plain words.
 * Agents whose email already has a "way overdue" section are told the night for those
 * leads there, so they are not told twice. Nothing when sweeping is already running
 * (audit day on or after the start date), or when no date has been set.
 */
export function sweepNotice(digest) {
  if (!digest.sweepsStartOn || digest.sweepsStartOn > "2026-12-31") return "";
  const audit = dayOf(digest.auditDay);
  if (audit && audit >= digest.sweepsStartOn) return "";
  if (digest.neglected?.length) return "";
  const flagged = [...(digest.atRisk ?? []), ...(digest.neglected ?? [])];
  const dests = [...new Set(flagged.map((r) => r.pondName || "the team pond"))];
  const dest = dests.length === 1 ? dests[0] : dests.length === 0 ? "the team pond" : "the team pond (DNC-tagged leads go to Missed Opportunities)";
  return `Heads up: starting the night of ${formatNight(digest.sweepsStartOn)}, any lead that has been flagged and still has not been contacted will be moved out of your name to ${dest}.`;
}

const firstName = (digest) => String(digest.agent ?? "").trim().split(/\s+/)[0] || "there";

const quiet = (r) =>
  r.daysSinceTouch !== undefined ? ` — no contact in ${r.daysSinceTouch} days` : "";

const moveNight = (r, digest) => {
  const night = mixedSweepDates(digest) && r.sweepOn ? ` — moves the night of ${formatNight(r.sweepOn)}` : "";
  const pond = mixedPonds(digest) && r.pondName ? ` — to ${r.pondName}` : "";
  return `${night}${pond}`;
};

const line = (r, digest) => `  • ${r.name}${quiet(r)}${r.source ? ` (${r.source})` : ""}${moveNight(r, digest)}`;

const waitLine = (r) =>
  `  • ${r.name} — waiting ${r.waitingDays ?? "?"} days for a call back${r.source ? ` (${r.source})` : ""}`;

/** Live-stage clients past the line: never moved, the escalation contact is told. */
export const escalationSentence = (digest) =>
  `these stay with you (they are never moved to a pond), and ${digest.escalateToName || "your team lead"} has been sent the list. Reach out today.`;

const HOW_IT_WORKS = [
  "How this works:",
  "  • \"At risk\" means it has been longer than the follow-up time for that lead since you last called, texted or emailed them.",
  "  • When a lead is flagged, we add a note to it in Follow Up Boss.",
  "  • A call, text or hand-written email you log on the lead resets the clock and clears it from this list. Automatic emails (action plans, drips, bulk sends) do not count.",
  "  • A lead is only moved to the pond after it has been flagged and still has not been contacted.",
];

/** Plain-text digest. Short on purpose — agents read this on a phone. */
export function renderDigestText(digest) {
  const parts = [`Hi ${firstName(digest)},`, "", ADMIN_MESSAGE, ""];
  if (sweepNotice(digest)) parts.push(sweepNotice(digest), "");

  // Ordered by urgency: someone who reached out and heard nothing, then the
  // ones furthest behind, then the ones on the clock, then — last, as a record —
  // the ones already gone.
  if (digest.unanswered?.length) {
    parts.push(`THEY CONTACTED YOU AND NOBODY HAS CALLED THEM BACK (${digest.unanswered.length}) — call these first (a call, text or hand-written email back clears them):`);
    parts.push(...digest.unanswered.map(waitLine), "");
  }
  if (digest.neglected.length) {
    parts.push(`WAY OVERDUE (${digest.neglected.length}) — reach out to these today:`);
    parts.push(pondSentence(digest), "");
    parts.push(...digest.neglected.map((r) => line(r, digest)), "");
  }
  if (digest.atRisk.length) {
    parts.push(`AT RISK (${digest.atRisk.length}) — it has been too long since you contacted these:`);
    parts.push(...digest.atRisk.map(line), "");
  }
  if (digest.escalated?.length) {
    parts.push(`CLIENTS PAST THE FOLLOW-UP LINE (${digest.escalated.length}) — ${escalationSentence(digest)}`);
    parts.push(...digest.escalated.map(line), "");
  }
  if (digest.swept?.length) {
    parts.push(`MOVED TO THE POND TONIGHT (${digest.swept.length}) — no longer assigned to you:`);
    parts.push(...digest.swept.map(line), "");
  }

  parts.push(...HOW_IT_WORKS);
  return parts.join("\n");
}

export function renderDigestHtml(digest) {
  const esc = (s) =>
    String(s).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
  const list = (rows, digest = null) =>
    `<ul>${rows
      .map((r) => `<li><strong>${esc(r.name)}</strong>${quiet(r)}${r.source ? ` <em>(${esc(r.source)})</em>` : ""}${digest ? moveNight(r, digest) : ""}</li>`)
      .join("")}</ul>`;

  const waitList = (rows) =>
    `<ul>${rows
      .map((r) => `<li><strong>${esc(r.name)}</strong> — waiting ${r.waitingDays ?? "?"} days for a call back${r.source ? ` <em>(${esc(r.source)})</em>` : ""}</li>`)
      .join("")}</ul>`;

  return [
    `<p>Hi ${esc(firstName(digest))},</p>`,
    `<p><strong>${esc(ADMIN_MESSAGE)}</strong></p>`,
    sweepNotice(digest) ? `<p>${esc(sweepNotice(digest))}</p>` : "",
    digest.unanswered?.length
      ? `<h3>They contacted you and nobody has called them back (${digest.unanswered.length})</h3><p style="color:#666">Call these first. A call, text or hand-written email back clears them.</p>${waitList(digest.unanswered)}`
      : "",
    digest.neglected.length
      ? `<h3>Way overdue (${digest.neglected.length})</h3><p>${esc(pondSentence(digest))}</p>${list(digest.neglected, digest)}`
      : "",
    digest.atRisk.length
      ? `<h3>At risk (${digest.atRisk.length})</h3><p style="color:#666">It has been too long since you contacted these.</p>${list(digest.atRisk)}`
      : "",
    digest.escalated?.length
      ? `<h3>Clients past the follow-up line (${digest.escalated.length})</h3><p>${esc(escalationSentence(digest))}</p>${list(digest.escalated)}`
      : "",
    digest.swept?.length
      ? `<h3>Moved to the pond tonight (${digest.swept.length})</h3><p style="color:#666">No longer assigned to you.</p>${list(digest.swept)}`
      : "",
    `<p style="color:#666"><strong>How this works:</strong> &ldquo;At risk&rdquo; means it has been longer than the follow-up time for that lead since you last called, texted or emailed them. When a lead is flagged, we add a note to it in Follow Up Boss. A call, text or hand-written email you log on the lead resets the clock and clears it from this list. Automatic emails (action plans, drips, bulk sends) do not count. A lead is only moved to the pond after it has been flagged and still has not been contacted.</p>`,
  ].join("");
}

/**
 * Deliver the digests.
 *
 * An agent whose only non-compliant leads were all swept tonight gets no task:
 * there is nothing left for them to act on, and the sweep note on each lead
 * already says what happened.
 *
 * channel:
 *   "email"       one email per agent. Needs RESEND_API_KEY and agent emails.
 *   "fub_task"    one task per agent inside FUB, attached to their most overdue
 *                 lead. No email infrastructure, and tasks notify only the
 *                 assignee — unlike notes, which email the whole team.
 *   "report_only" render into the daily report, send nothing.
 */
export async function deliverDigests(digests, { channel = "report_only", fub, usersById = new Map(), dry = true, log = console.error } = {}) {
  const delivered = [];
  const failed = [];

  // One clear failure beats thirty identical 401s. A missing key is a setup
  // problem, not thirty agent problems, and it should read that way.
  if (channel === "email" && !dry && !mailConfigured() && digests.length) {
    log("  RESEND_API_KEY is not set — no agent emails can be sent");
    return {
      delivered: [],
      failed: [{ agent: `all ${digests.length} agents`, atRisk: [], neglected: [], swept: [], reason: "RESEND_API_KEY is not set on the repository" }],
    };
  }

  for (const digest of digests) {
    try {
      if (channel === "email") {
        const email = usersById.get(digest.agentId)?.email;
        if (!email) {
          failed.push({ ...digest, reason: "no email address on the FUB user record" });
          continue;
        }
        if (!dry) await sendEmail(email, digest);
        delivered.push({ ...digest, via: `email:${email}` });
      } else if (channel === "fub_task") {
        // Anchor on a lead the agent still owns. A task hung on a lead that was
        // swept tonight opens in a pond the agent may not even be able to see.
        const anchor =
          digest.unanswered?.[0] ??
          [...digest.neglected, ...(digest.escalated ?? []), ...digest.atRisk].sort((a, b) => (b.daysSinceTouch ?? 0) - (a.daysSinceTouch ?? 0))[0];
        if (!anchor) continue;

        const total = new Set([...digest.atRisk, ...digest.neglected, ...(digest.escalated ?? []), ...(digest.unanswered ?? [])].map((r) => r.id ?? r)).size;
        const name =
          `LeadSweep: ${total} of your leads need a call or text` +
          (digest.neglected.length ? ` (${digest.neglected.length} way overdue)` : "");

        if (!dry) {
          await fub.request("POST", "/tasks", {
            body: { personId: anchor.id, assignedUserId: digest.agentId, name: name.slice(0, 255), dueDate: new Date().toISOString().slice(0, 10) },
          });
          await fub.note(anchor.id, renderDigestText(digest), "LeadSweep: your at-risk leads");
        }
        delivered.push({ ...digest, via: `fub_task:${anchor.id}` });
      } else {
        delivered.push({ ...digest, via: "report_only" });
      }
    } catch (err) {
      log(`  alert to ${digest.agent} failed: ${err.message}`);
      failed.push({ ...digest, reason: err.message });
    }
  }

  return { delivered, failed };
}

export function digestSubject(digest) {
  const waiting = digest.unanswered?.length ?? 0;
  // Count each lead once, and never count the waiting leads inside "need a call or text":
  // they are a separate section, so the subject must add up to the body.
  const waitingIds = new Set((digest.unanswered ?? []).map((r) => r.id ?? r));
  const others = [...digest.atRisk, ...digest.neglected, ...(digest.escalated ?? [])].filter((r) => !waitingIds.has(r.id ?? r)).length;
  if (waiting && others) return `${waiting} lead${waiting === 1 ? "" : "s"} waiting on a call back, ${others} more need a call or text`;
  if (waiting) return `${waiting} lead${waiting === 1 ? "" : "s"} waiting on a call back`;
  return `${others} of your leads need a call or text`;
}

async function sendEmail(to, digest) {
  await sendMail({
    to,
    subject: digestSubject(digest),
    html: renderDigestHtml(digest),
    text: renderDigestText(digest),
  });
}

/** Agent scoreboard section for the daily report, including At Bats metrics. */
export function renderAtBatsSection(agentStats, { windowDays = 180 } = {}) {
  if (!agentStats.length) return "";
  const lines = [
    `## At Bats — last ${windowDays} days`,
    "",
    "| Agent | At bats | Pond claims | Converted | Conversion | Retention |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const a of agentStats) {
    lines.push(
      `| ${a.agent} | ${a.atBats} | ${a.pondClaims} | ${a.converted} | ${formatRate(a.conversionRate)} | ${formatRate(a.retentionRate)} |`
    );
  }
  lines.push("");
  return lines.join("\n");
}
