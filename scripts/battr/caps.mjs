/**
 * Hard nightly caps, shared by nudges and sweeps (rules.max*PerAgentPerNight /
 * rules.max*PerNight).
 *
 * TWO LIMITS, IN THIS ORDER
 *   1. TOTAL. If the number of leads that would be acted on is OVER the total, the
 *      night does NOTHING and the whole list goes to Mike instead. The total is
 *      counted BEFORE the per-agent limit on purpose: it is a circuit breaker for a
 *      night that is simply wrong (1,063 nudges against Battr's 14), and it must
 *      trip on one agent with 200 leads as surely as on thirty agents with 7.
 *   2. PER AGENT. At or under the total, no agent is acted on for more than
 *      `perAgent` leads in one night; the worst-neglected come first and the rest
 *      wait, listed, for another night.
 *
 * Pure: no I/O, so the rule can be tested without a Follow Up Boss.
 */

const lower = (s) => String(s ?? "").trim().toLowerCase();

/** YYYY-MM-DD in Pacific time, matching `ptDate` — used only to decide the SOI window. */
function pacificDate(d) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

/** True when the assigned-to name is one of `rules.soiAgents` (case-insensitive). */
export function isSoiAgent(ownerName, rules) {
  if (!ownerName) return false;
  const set = new Set((rules?.soiAgents ?? []).map(lower));
  return set.has(lower(ownerName));
}

/**
 * Temporary SOI sweep-order window (Mike, 30 Nov 2026). True on audit days on or
 * before `rules.prioritizeSoiSweepsUntil`. A missing or empty date turns it off.
 * `auditDay` may be a YYYY-MM-DD string or a Date (read in Pacific time).
 */
export function prioritizeSoiSweepsOn(rules, auditDay) {
  const until = rules?.prioritizeSoiSweepsUntil;
  if (!until) return false;
  const day =
    typeof auditDay === "string"
      ? auditDay.slice(0, 10)
      : auditDay instanceof Date && !Number.isNaN(auditDay.getTime())
        ? pacificDate(auditDay)
        : null;
  return Boolean(day) && day <= until;
}

export function planCaps(
  items,
  {
    perAgent,
    total,
    batch = null,
    ceiling = null,
    batchVerb = "warned",
    rank = (item) => item.daysSinceTouch ?? 0,
    priority = () => 0,
    orderNote = "most overdue first",
    agentOf = (item) => item.owner ?? "(unassigned)",
  }
) {
  // Higher priority first, then most overdue. A default priority of 0 keeps the
  // historical "most overdue first" order (nudges, and sweeps after the SOI window).
  const ordered = orderForCaps(items, { rank, priority });

  // TRIP MODE (the default): over `total`, do nothing. BATCH MODE (nudges since 22 Nov
  // 2026, sweeps since 28 Nov 2026): work the backlog down `batch` leads a night, most
  // overdue first, and trip only past `ceiling` — a night so big it is a fault, not a
  // backlog. A null/undefined ceiling never trips.
  const tripAt = batch !== null ? ceiling ?? Infinity : total;
  const limit = batch !== null ? batch : total;
  const reason =
    batch !== null
      ? `over the sanity ceiling of ${tripAt} — nothing is done tonight`
      : `over the nightly total of ${total} — nothing is done tonight`;

  if (ordered.length > tripAt) {
    return {
      tripped: true,
      total: ordered.length,
      send: [],
      sendIds: new Set(),
      held: ordered.map((item) => ({ ...item, holdReason: reason })),
      heldIds: new Set(ordered.map((item) => item.id)),
    };
  }

  const perAgentCount = new Map();
  const send = [];
  const held = [];
  for (const item of ordered) {
    const agent = agentOf(item);
    const n = perAgentCount.get(agent) ?? 0;
    if (n >= perAgent) {
      held.push({ ...item, holdReason: `${agent} already has ${perAgent} tonight (per-agent limit)` });
    } else if (send.length >= limit) {
      held.push({
        ...item,
        holdReason:
          batch !== null
            ? `waiting its turn: the backlog is ${batchVerb} ${batch} a night, ${orderNote}`
            : `over the nightly total of ${total}`,
      });
    } else {
      send.push(item);
      perAgentCount.set(agent, n + 1);
    }
  }

  // Nights until the backlog is gone at this pace (the per-agent limit can be the slower of the two).
  const byAgent = new Map();
  for (const item of ordered) byAgent.set(agentOf(item), (byAgent.get(agentOf(item)) ?? 0) + 1);
  const nightsToClear = ordered.length
    ? Math.max(Math.ceil(ordered.length / limit), ...[...byAgent.values()].map((n) => Math.ceil(n / perAgent)))
    : 0;

  return {
    tripped: false,
    total: ordered.length,
    send,
    sendIds: new Set(send.map((item) => item.id)),
    held,
    heldIds: new Set(held.map((item) => item.id)),
    nightsToClear,
  };
}

/** Plain-text list of leads grouped by agent, for the over-the-cap email. */
export function renderCapList(items, { agentOf = (item) => item.owner ?? "(unassigned)" } = {}) {
  const byAgent = new Map();
  for (const item of items) {
    const agent = agentOf(item);
    if (!byAgent.has(agent)) byAgent.set(agent, []);
    byAgent.get(agent).push(item);
  }
  return [...byAgent.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([agent, rows]) =>
      [`${agent} (${rows.length})`, ...rows.map((r) => `  • ${r.name} (#${r.id}) — ${r.stage || "no stage"}, ${r.source || "no source"}, ${r.daysSinceTouch ?? "?"} days quiet`)].join("\n")
    )
    .join("\n\n");
}

/** Same order planCaps uses: higher priority, then most overdue. */
export function orderForCaps(items, { rank = (item) => item.daysSinceTouch ?? 0, priority = () => 0 } = {}) {
  return [...items].sort(
    (a, b) => priority(b) - priority(a) || rank(b) - rank(a) || (b.daysSinceTouch ?? 0) - (a.daysSinceTouch ?? 0)
  );
}

/**
 * Whether this lead takes a sweep slot, given sweeps that have already landed.
 *
 * The nightly batch, the per-agent cap and the per-pond cap count a lead only when
 * the decision is "send". A skip (upcoming task is already off the queue; pond
 * missing, pond full, or any other sweep-time hold passed as `skip`) does not
 * increment those counts, so the next eligible lead can fill the slot.
 * `counts` is not modified here — the caller increments it only after the sweep lands.
 *
 * @returns {{ action: "send", pond: { id: string|number, name: string } } | { action: "hold", reason: string }}
 */
export function sweepSlotDecision(
  lead,
  counts,
  {
    perAgent,
    batch,
    pondCap = Infinity,
    pondOf = () => ({ id: "pond", name: "Shark Tank" }),
    skip = () => null,
    orderNote = "most overdue first",
    agentOf = (item) => item.owner ?? "(unassigned)",
  } = {}
) {
  const skipReason = skip(lead);
  if (skipReason) return { action: "hold", reason: skipReason };

  const agent = agentOf(lead);
  if ((counts?.agents?.get(agent) ?? 0) >= perAgent) {
    return { action: "hold", reason: `${agent} already has ${perAgent} tonight (per-agent limit)` };
  }
  if ((counts?.sent ?? 0) >= batch) {
    return { action: "hold", reason: `waiting its turn: the backlog is swept ${batch} a night, ${orderNote}` };
  }

  const pond = pondOf(lead);
  if (!pond?.id) {
    return { action: "hold", reason: `sweep pond "${pond?.name || "unknown"}" not found in FUB` };
  }
  if ((counts?.ponds?.get(pond.id) ?? 0) >= pondCap) {
    return { action: "hold", reason: `per-pond cap reached (${pondCap} to ${pond.name} this run)` };
  }
  return { action: "send", pond };
}

/**
 * Fill one nightly sweep batch from an ordered queue. Assumes every "send" lands.
 * The audit loop uses `sweepSlotDecision` itself and increments counts only after
 * the Follow Up Boss write succeeds, so a failed sweep leaves the slot open too.
 */
export function fillSweepBatch(ordered, opts = {}) {
  const agentOf = opts.agentOf ?? ((item) => item.owner ?? "(unassigned)");
  const counts = {
    sent: opts.sent ?? 0,
    agents: new Map(opts.agents ?? []),
    ponds: new Map(opts.ponds ?? []),
  };
  const send = [];
  const held = [];
  for (const lead of ordered) {
    const decision = sweepSlotDecision(lead, counts, opts);
    if (decision.action === "hold") {
      held.push({ ...lead, holdReason: decision.reason });
      continue;
    }
    send.push(lead);
    counts.sent += 1;
    const agent = agentOf(lead);
    counts.agents.set(agent, (counts.agents.get(agent) ?? 0) + 1);
    counts.ponds.set(decision.pond.id, (counts.ponds.get(decision.pond.id) ?? 0) + 1);
  }
  return {
    send,
    sendIds: new Set(send.map((item) => item.id)),
    held,
    heldIds: new Set(held.map((item) => item.id)),
    counts,
  };
}
