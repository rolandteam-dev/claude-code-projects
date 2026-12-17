/**
 * High intent sellers for the Segment Watch daily email.
 *
 * Asks are read from homeowner_intent_events. Repeat viewers are read from
 * dashboard view timestamps already on the homeowner row. Fello seller
 * inquiries are read from Follow Up Boss on each run (see felloIntent.ts) and
 * stored with a `fello:<event id>` key. The assigned-agent name is not stored
 * on the homeowner, so a missing name gets one best-effort people lookup.
 *
 * A contact is listed only for a qualifying action inside the report window
 * that report_seen has not already sent. Fello events on the morning email
 * qualify only from the start of the previous Pacific day; older Fello events
 * still add to the score. The admin page (dedupe off) uses the selected window
 * for Fello too. The score that orders them sums every distinct event and
 * repeat-viewer signal they have, decayed by age.
 */
import { findAlertPerson } from "@/lib/homeowners/agentAlert";
import { homeownerBrand } from "@/lib/homeowners/brand";
import {
  emptyFelloPull,
  felloNewSince,
  isFelloIntentHit,
  pullFelloSellerIntent,
  type FelloPullResult,
  type FelloPullStats,
} from "@/lib/reports/felloIntent";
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
import {
  scoreIntentSignals,
  type IntentScoreLine,
  type IntentSignal,
} from "@/lib/homeowners/intentScore";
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
  /** Raw total after the repeat-viewer cap. Rows sort on this. */
  score: number;
  scoreRounded: number;
  /** "Score 142: Cash offer (2d ago) + 3 other actions" */
  reason: string;
  /** Every event that went into the score, strongest contribution first. */
  breakdown: IntentScoreLine[];
  /** Uncapped decayed repeat-viewer points, for the admin cap note. */
  repeatViewerPoints: number;
  repeatViewerCapped: boolean;
};

export type HighIntentSelectOpts = {
  now?: Date;
  halfLifeDays?: number;
  /**
   * Events that add to the score but do not put someone on the list
   * (outside the report window, or already marked seen).
   */
  history?: Hit[];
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

function actionOf(hit: Hit): HighIntentAction {
  return {
    action: hit.action,
    label: intentLabel(hit.action, hit.channel),
    when: formatIntentWhen(hit.occurredAt),
    at: hit.occurredAt,
    rank: intentRank(hit.action),
  };
}

function signalOf(hit: Hit): IntentSignal {
  return {
    action: hit.action,
    channel: hit.channel,
    occurredAt: hit.occurredAt,
    dedupeKey: hit.dedupeKey,
  };
}

function blankPerson(groupKey: string, hit: Hit): HighIntentPerson {
  const action = actionOf(hit);
  return {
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
    score: 0,
    scoreRounded: 0,
    reason: "Score 0",
    breakdown: [],
    repeatViewerPoints: 0,
    repeatViewerCapped: false,
  };
}

/** Fill identity gaps. Qualifying hits also append the action line shown in the email. */
function mergeHit(person: HighIntentPerson, hit: Hit, addAction: boolean) {
  if (addAction) {
    const action = actionOf(hit);
    if (!person.actions.some((item) => item.label === action.label && item.at === action.at)) {
      person.actions.push(action);
    }
    person.rank = Math.min(person.rank, action.rank);
  }
  if (!person.fubPersonId && hit.who.fubPersonId) person.fubPersonId = hit.who.fubPersonId;
  if (!person.assignedAgent && hit.assignedAgent.trim()) person.assignedAgent = hit.assignedAgent.trim();
  if (!person.address && formatIntentAddress(hit.who)) person.address = formatIntentAddress(hit.who);
  if (person.name === "Unnamed contact") person.name = personName(hit.who);
  if (Date.parse(hit.occurredAt) > Date.parse(person.latestAt)) person.latestAt = hit.occurredAt;
}

/**
 * Drop unsubscribed / bounced rows and already-reported keys, then one row per
 * person. Already-reported keys and `opts.history` still count toward the score
 * when that person has some other qualifying action.
 */
export function selectHighIntent(
  hits: Hit[],
  seenKeys?: Set<string>,
  opts?: HighIntentSelectOpts,
): HighIntentPerson[] {
  const groups = new Map<string, { person: HighIntentPerson; signals: IntentSignal[] }>();
  const seenDropped: Hit[] = [];
  for (const hit of hits) {
    if (!hit.who.subscribed) continue;
    if (seenKeys?.has(hit.dedupeKey)) {
      seenDropped.push(hit);
      continue;
    }
    const groupKey = intentGroupKey(hit.who);
    if (!groupKey) continue;
    const existing = groups.get(groupKey);
    if (!existing) {
      groups.set(groupKey, { person: blankPerson(groupKey, hit), signals: [signalOf(hit)] });
      continue;
    }
    mergeHit(existing.person, hit, true);
    existing.signals.push(signalOf(hit));
  }

  for (const hit of [...seenDropped, ...(opts?.history ?? [])]) {
    const groupKey = intentGroupKey(hit.who);
    if (!groupKey) continue;
    const existing = groups.get(groupKey);
    if (!existing) continue;
    mergeHit(existing.person, hit, false);
    existing.signals.push(signalOf(hit));
  }

  const people = [...groups.values()].map(({ person, signals }) => {
    const scored = scoreIntentSignals(signals, { now: opts?.now, halfLifeDays: opts?.halfLifeDays });
    person.score = scored.score;
    person.scoreRounded = scored.rounded;
    person.reason = scored.reason;
    person.breakdown = scored.breakdown;
    person.repeatViewerPoints = scored.repeatViewerPoints;
    person.repeatViewerCapped = scored.repeatViewerCapped;
    for (const line of scored.breakdown) {
      if (Date.parse(line.at) > Date.parse(person.latestAt)) person.latestAt = line.at;
    }
    person.actions.sort((a, b) => a.rank - b.rank || Date.parse(b.at) - Date.parse(a.at));
    return person;
  });
  people.sort((a, b) => b.score - a.score || Date.parse(b.latestAt) - Date.parse(a.latestAt));
  return people;
}

/** Every repeat-viewer crossing on these homeowners, including ones outside the report window. */
function repeatHitsFrom(people: HomeownerIdentity[]): Hit[] {
  const seen = new Set<string>();
  const hits: Hit[] = [];
  for (const who of people) {
    const id = who.token || intentGroupKey(who);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (!who.subscribed) continue;
    const groupKey = intentGroupKey(who);
    if (!groupKey) continue;
    for (const crossing of repeatViewerCrossings(who.views)) {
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

function dedupeHits(hits: Hit[]): Hit[] {
  const seen = new Set<string>();
  const out: Hit[] = [];
  for (const hit of hits) {
    if (!hit.dedupeKey || seen.has(hit.dedupeKey)) continue;
    seen.add(hit.dedupeKey);
    out.push(hit);
  }
  return out;
}

function matchCacheKey(event: StoredIntent): string {
  if (event.token.trim()) return `t:${event.token.trim()}`;
  if (event.fubPersonId.trim()) return `f:${event.fubPersonId.trim()}`;
  if (event.email.trim()) return `e:${event.email.trim().toLowerCase()}`;
  return "";
}

async function hitsFromStored(events: StoredIntent[]): Promise<Hit[]> {
  const cache = new Map<string, HomeownerIdentity | null>();
  const hits: Hit[] = [];
  for (const event of events) {
    const cacheKey = matchCacheKey(event);
    let who: HomeownerIdentity | null = null;
    if (cacheKey && cache.has(cacheKey)) {
      who = cache.get(cacheKey) ?? null;
    } else {
      try {
        who = await homeownerStore().matchHomeowner({
          token: event.token,
          email: event.email,
          fubPersonId: event.fubPersonId,
        });
      } catch {
        who = null;
      }
      if (cacheKey) cache.set(cacheKey, who);
    }
    if (!who) {
      if (!isFelloIntentHit(event)) continue;
      who = {
        token: event.token,
        firstName: event.firstName,
        lastName: event.lastName,
        email: event.email,
        phone: event.phone,
        address: event.address,
        city: event.city,
        state: event.state,
        zip: event.zip,
        fubPersonId: event.fubPersonId,
        subscribed: true,
        views: [],
      };
    } else if (isFelloIntentHit(event)) {
      who = {
        ...who,
        firstName: who.firstName || event.firstName,
        lastName: who.lastName || event.lastName,
        phone: who.phone || event.phone,
        address: who.address || event.address,
        city: who.city || event.city,
        state: who.state || event.state,
        zip: who.zip || event.zip,
        fubPersonId: who.fubPersonId || event.fubPersonId,
      };
    }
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

/**
 * Fill agent names that were not captured when the ask was logged.
 * `people` is already highest-score first, so the lookup budget goes to them.
 * Bounded so the cron still sends.
 */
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
 * mark keys seen. The score also includes older events and events already
 * marked seen; those do not add a row by themselves.
 */
export async function loadHighIntent(opts: {
  lookbackDays: number;
  dryRun?: boolean;
  dedupe?: boolean;
  now?: Date;
  lookupAgent?: (who: { email?: string; phone?: string }) => Promise<string>;
  agentMax?: number;
  agentBudgetMs?: number;
  felloBudgetMs?: number;
  /** Tests pass a finished pull. Production reads Follow Up Boss. */
  loadFello?: (opts: { dryRun: boolean; now: Date; lookbackDays: number }) => Promise<FelloPullResult>;
  onFello?: (stats: FelloPullStats) => void;
}): Promise<HighIntentPerson[]> {
  const now = opts.now ?? new Date();
  const sinceMs = now.getTime() - opts.lookbackDays * DAY_MS;
  // Repeat-viewer math needs the 7 days before a crossing that lands in the window.
  const viewSince = new Date(sinceMs - 7 * DAY_MS).toISOString();
  let fello = emptyFelloPull();
  try {
    fello = opts.loadFello
      ? await opts.loadFello({ dryRun: !!opts.dryRun, now, lookbackDays: opts.lookbackDays })
      : await pullFelloSellerIntent({
          dryRun: !!opts.dryRun,
          now,
          lookbackDays: opts.lookbackDays,
          budgetMs: opts.felloBudgetMs,
        });
  } catch (error) {
    console.error(`[daily-reports] fello pull failed ${error instanceof Error ? error.message : String(error)}`);
    fello = emptyFelloPull();
  }
  opts.onFello?.(fello.stats);
  const blockedIds = new Set(fello.suppressedPersonIds);
  const blockedEmails = new Set(fello.suppressedEmails.map((email) => email.trim().toLowerCase()).filter(Boolean));
  const blocked = (who: HomeownerIdentity) =>
    (!!who.fubPersonId && blockedIds.has(who.fubPersonId)) ||
    (!!who.email && blockedEmails.has(who.email.trim().toLowerCase()));
  const [stored, viewers] = await Promise.all([
    listIntentEventsSince(new Date(0)),
    homeownerStore().listSubscribedViewersSince(viewSince).catch(() => []),
  ]);
  const storedHits = (await hitsFromStored(stored)).filter((hit) => !blocked(hit.who));
  const felloHits = fello.hits.filter((hit) => hit.who.subscribed && !blocked(hit.who));
  const all = dedupeHits([
    ...storedHits,
    ...felloHits,
    ...repeatHitsFrom([...storedHits.map((hit) => hit.who), ...felloHits.map((hit) => hit.who), ...viewers]),
  ]).filter((hit) => hit.who.subscribed && hit.dedupeKey);
  const newSinceMs = felloNewSince(now).getTime();
  const emailMode = opts.dedupe !== false;
  const qualifies = (hit: Hit) => {
    const at = Date.parse(hit.occurredAt);
    if (!Number.isFinite(at)) return false;
    if (emailMode && isFelloIntentHit(hit)) return at >= newSinceMs;
    return withinWindow(hit.occurredAt, sinceMs);
  };
  const inWindow = all.filter(qualifies);
  const older = all.filter((hit) => !qualifies(hit));
  let seenKeys: Set<string> | undefined;
  if (opts.dedupe !== false) {
    const keyed = inWindow.map((hit) => ({ ...hit, mlsNumber: hit.dedupeKey }));
    const kept = await filterNew("intent", keyed, { dryRun: opts.dryRun });
    const allowed = new Set(kept.map((hit) => hit.dedupeKey));
    seenKeys = new Set(inWindow.map((hit) => hit.dedupeKey).filter((key) => !allowed.has(key)));
  }
  const people = selectHighIntent(inWindow, seenKeys, { history: older, now });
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
          <div style="font-size:13px;font-weight:600;color:#3f3d56;margin-top:4px;">${esc(person.reason)}</div>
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
