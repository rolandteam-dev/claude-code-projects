/**
 * High intent sellers for the Segment Watch daily email.
 *
 * Asks are read from homeowner_intent_events. Repeat viewers are read from
 * dashboard view timestamps already on the homeowner row. Neither path calls
 * Follow Up Boss for the action itself. The assigned-agent name is not stored
 * on the homeowner, so a missing name gets one best-effort people lookup.
 */
import { findAlertPerson } from "@/lib/homeowners/agentAlert";
import { homeownerBrand } from "@/lib/homeowners/brand";
import {
  formatIntentAddress,
  formatIntentWhen,
  intentGroupKey,
  intentLabel,
  intentRank,
  repeatViewerCrossings,
  repeatViewerDedupeKey,
  type IntentAction,
} from "@/lib/homeowners/intent";
import { listIntentEventsSince, type StoredIntent } from "@/lib/homeowners/intentLog";
import { homeownerStore, type HomeownerIdentity } from "@/lib/homeowners/store";
import { filterNew } from "@/lib/reports/seen";

const DAY_MS = 86_400_000;

export type HighIntentAction = {
  action: IntentAction;
  label: string;
  when: string;
  at: string;
  rank: number;
};

export type HighIntentPerson = {
  groupKey: string;
  token: string;
  name: string;
  email: string;
  phone: string;
  address: string;
  fubPersonId: string;
  assignedAgent: string;
  actions: HighIntentAction[];
  rank: number;
  latestAt: string;
};

type Hit = {
  dedupeKey: string;
  action: IntentAction;
  channel: string;
  occurredAt: string;
  assignedAgent: string;
  who: HomeownerIdentity;
};

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function fubPersonUrl(personId: string, subdomain?: string): string {
  const sub = (subdomain || process.env.FUB_ACCOUNT_SUBDOMAIN || "therolandteam1").trim() || "therolandteam1";
  return `https://${sub}.followupboss.com/2/people/view/${encodeURIComponent(personId)}`;
}

function personName(who: { firstName?: string; lastName?: string }): string {
  return [who.firstName, who.lastName].filter(Boolean).join(" ").trim() || "Unnamed contact";
}

function withinWindow(iso: string, sinceMs: number): boolean {
  const t = Date.parse(iso);
  return Number.isFinite(t) && t >= sinceMs;
}

/** Drop unsubscribed / bounced rows and already-reported keys, then one row per person. */
export function selectHighIntent(hits: Hit[], seenKeys?: Set<string>): HighIntentPerson[] {
  const groups = new Map<string, HighIntentPerson>();
  for (const hit of hits) {
    if (!hit.who.subscribed) continue;
    if (seenKeys?.has(hit.dedupeKey)) continue;
    const groupKey = intentGroupKey(hit.who);
    if (!groupKey) continue;
    const action: HighIntentAction = {
      action: hit.action,
      label: intentLabel(hit.action, hit.channel),
      when: formatIntentWhen(hit.occurredAt),
      at: hit.occurredAt,
      rank: intentRank(hit.action),
    };
    const existing = groups.get(groupKey);
    if (!existing) {
      groups.set(groupKey, {
        groupKey,
        token: hit.who.token,
        name: personName(hit.who),
        email: hit.who.email ?? "",
        phone: hit.who.phone ?? "",
        address: formatIntentAddress(hit.who),
        fubPersonId: hit.who.fubPersonId ?? "",
        assignedAgent: hit.assignedAgent.trim(),
        actions: [action],
        rank: action.rank,
        latestAt: hit.occurredAt,
      });
      continue;
    }
    if (!existing.actions.some((item) => item.label === action.label && item.at === action.at)) {
      existing.actions.push(action);
    }
    if (!existing.fubPersonId && hit.who.fubPersonId) existing.fubPersonId = hit.who.fubPersonId;
    if (!existing.assignedAgent && hit.assignedAgent.trim()) existing.assignedAgent = hit.assignedAgent.trim();
    if (!existing.address && formatIntentAddress(hit.who)) existing.address = formatIntentAddress(hit.who);
    if (existing.name === "Unnamed contact") existing.name = personName(hit.who);
    if (Date.parse(hit.occurredAt) > Date.parse(existing.latestAt)) existing.latestAt = hit.occurredAt;
    existing.rank = Math.min(existing.rank, action.rank);
  }
  const people = [...groups.values()];
  for (const person of people) {
    person.actions.sort((a, b) => a.rank - b.rank || Date.parse(b.at) - Date.parse(a.at));
  }
  people.sort((a, b) => a.rank - b.rank || Date.parse(b.latestAt) - Date.parse(a.latestAt));
  return people;
}

function repeatHits(viewers: HomeownerIdentity[], sinceMs: number): Hit[] {
  const hits: Hit[] = [];
  for (const who of viewers) {
    if (!who.subscribed) continue;
    const groupKey = intentGroupKey(who);
    if (!groupKey) continue;
    for (const crossing of repeatViewerCrossings(who.views)) {
      if (!withinWindow(crossing.at, sinceMs)) continue;
      hits.push({
        dedupeKey: repeatViewerDedupeKey(groupKey, crossing.day),
        action: "repeat_viewer",
        channel: "dashboard",
        occurredAt: crossing.at,
        assignedAgent: "",
        who,
      });
    }
  }
  return hits;
}

async function hitsFromStored(events: StoredIntent[]): Promise<Hit[]> {
  const hits: Hit[] = [];
  for (const event of events) {
    let who: HomeownerIdentity | null = null;
    try {
      who = await homeownerStore().matchHomeowner({
        token: event.token,
        email: event.email,
        fubPersonId: event.fubPersonId,
      });
    } catch {
      who = null;
    }
    if (!who) continue;
    hits.push({
      dedupeKey: event.dedupeKey,
      action: event.action,
      channel: event.channel,
      occurredAt: event.occurredAt,
      assignedAgent: event.assignedAgent,
      who,
    });
  }
  return hits;
}

async function defaultLookup(who: { email?: string; phone?: string }): Promise<string> {
  if (!(process.env.FUB_API_KEY ?? "").trim()) return "";
  try {
    const person = await findAlertPerson(who);
    return person?.assignedName?.trim() ?? "";
  } catch {
    return "";
  }
}

/** Fill agent names that were not captured when the ask was logged. Bounded so the cron still sends. */
export async function fillAssignedAgents(
  people: HighIntentPerson[],
  lookup: (who: { email?: string; phone?: string }) => Promise<string>,
  opts?: { max?: number; budgetMs?: number },
): Promise<void> {
  const max = opts?.max ?? 40;
  const budgetMs = opts?.budgetMs ?? 12_000;
  const started = Date.now();
  let looked = 0;
  for (const person of people) {
    if (person.assignedAgent) continue;
    if (looked >= max || Date.now() - started > budgetMs) break;
    if (!person.email && !person.phone) continue;
    looked += 1;
    try {
      const name = (await lookup({ email: person.email, phone: person.phone })).trim();
      if (name) person.assignedAgent = name;
    } catch {
      // The row still sends. The FUB contact link is the fallback.
    }
  }
}

/**
 * Homeowners who took a high-intent action inside the look-back and have not
 * been reported yet (unless dedupe is off, for the admin page). Unsubscribed
 * and bounced contacts (`subscribed === false`) are left out. Dry-run does not
 * mark keys seen.
 */
export async function loadHighIntent(opts: {
  lookbackDays: number;
  dryRun?: boolean;
  dedupe?: boolean;
  now?: Date;
  lookupAgent?: (who: { email?: string; phone?: string }) => Promise<string>;
  agentMax?: number;
  agentBudgetMs?: number;
}): Promise<HighIntentPerson[]> {
  const now = opts.now ?? new Date();
  const sinceMs = now.getTime() - opts.lookbackDays * DAY_MS;
  const since = new Date(sinceMs);
  // Repeat-viewer math needs the 7 days before a crossing that lands in the window.
  const viewSince = new Date(sinceMs - 7 * DAY_MS).toISOString();
  const [stored, viewers] = await Promise.all([
    listIntentEventsSince(since),
    homeownerStore().listSubscribedViewersSince(viewSince).catch(() => []),
  ]);
  const hits = [...(await hitsFromStored(stored)), ...repeatHits(viewers, sinceMs)].filter(
    (hit) => hit.who.subscribed && hit.dedupeKey,
  );
  let fresh = hits;
  if (opts.dedupe !== false) {
    const keyed = hits.map((hit) => ({ ...hit, mlsNumber: hit.dedupeKey }));
    const kept = await filterNew("intent", keyed, { dryRun: opts.dryRun });
    const allowed = new Set(kept.map((hit) => hit.dedupeKey));
    fresh = hits.filter((hit) => allowed.has(hit.dedupeKey));
  }
  const people = selectHighIntent(fresh);
  await fillAssignedAgents(people, opts.lookupAgent ?? defaultLookup, {
    max: opts.agentMax,
    budgetMs: opts.agentBudgetMs,
  });
  return people;
}

export function renderHighIntentBlock(
  people: HighIntentPerson[],
  opts?: { href?: string; fubSubdomain?: string },
): string {
  const href = opts?.href || `${homeownerBrand.baseUrl.replace(/\/$/, "")}/admin/high-intent`;
  const count = people.length;
  const countColor = count > 0 ? "#8a6d2b" : "#9aa0a6";
  const header = `
    <a href="${esc(href)}" style="display:block;text-decoration:none;color:#3f3d56;">
      <div style="font-size:15px;font-weight:600;">High intent sellers — <span style="color:${countColor};">${count} new</span></div>
    </a>`;
  if (!people.length) {
    return `
      <div style="background:#fafafb;border:1px solid #d5d8de;border-radius:8px;padding:16px;margin-top:12px;">
        ${header}
        <div style="font-size:13px;color:#6a6f76;margin-top:8px;">Nothing new since the last report.</div>
      </div>`;
  }
  const rows = people
    .map((person) => {
      const link = person.fubPersonId
        ? fubPersonUrl(person.fubPersonId, opts?.fubSubdomain)
        : `${href}${href.includes("?") ? "&" : "?"}token=${encodeURIComponent(person.token)}`;
      const actions = person.actions
        .map(
          (action) =>
            `<div style="font-size:13px;color:#3f3d56;margin-top:2px;">${esc(action.label)} · ${esc(action.when)}</div>`,
        )
        .join("");
      const agent = person.assignedAgent.trim() || "—";
      return `
        <tr><td style="padding:10px 0;border-bottom:1px solid #eceef1;">
          <a href="${esc(link)}" style="font-size:15px;font-weight:600;color:#8a6d2b;text-decoration:none;">${esc(person.name)}</a>
          <div style="font-size:13px;color:#6a6f76;margin-top:2px;">${esc(person.address || "Address unavailable")}</div>
          ${actions}
          <div style="font-size:13px;color:#6a6f76;margin-top:2px;">Assigned agent: ${esc(agent)}</div>
        </td></tr>`;
    })
    .join("");
  return `
    <div style="background:#fafafb;border:1px solid #d5d8de;border-radius:8px;padding:16px;margin-top:12px;">
      ${header}
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:8px;">${rows}</table>
    </div>`;
}
