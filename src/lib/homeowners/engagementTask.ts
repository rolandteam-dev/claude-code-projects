/**
 * Hot-engagement Follow Up Boss task, and the matching agent email.
 *
 * The recipients table paints "Hot · 100" from `engagementScore`, but that
 * number is display-only. The dashboard view route records the view and, on
 * the first view of the day, posts a Follow Up Boss *event*. Crossing the Hot
 * cutoff is what creates a task.
 *
 * OFF unless ENGAGEMENT_TASK_ENABLED is exactly "true". Deduped to one task
 * per homeowner per cooldown (default 14 days). A Follow Up Boss error
 * releases the claim so the next view can retry, and never throws.
 *
 * Who gets the task:
 *   • Not in a pond, and FUB has an assigned user → that agent.
 *   • In a pond, or no assigned user → round-robin through
 *     ENGAGEMENT_TASK_POND_USER_IDS. Pond leads still carry assignedUserId
 *     (Follow Up Boss sets it to the pond's lead agent); assignedPondId is
 *     what decides membership, and a pond lead rotates anyway.
 *   • That list empty → ENGAGEMENT_TASK_FALLBACK_USER_ID.
 *   • Both empty → skip, and release the claim so the next view can retry.
 *
 * When AGENT_ALERTS_ENABLED is exactly "true", the same successful claim also
 * emails the user who received the task. The email does not have its own
 * cooldown and a send failure does not release the claim (the task already
 * exists). AGENT_ALERT_TO is a CC, or the To address when that user has no
 * email on file.
 */
import { FUB_BASE, fubHeaders } from "./fubMap";
import { notifyEngagementAssignee, agentAlertsEnabled } from "./agentAlert";
import { homeownerStore, engagementScore, pacificDay, type Homeowner } from "./store";

/** Same cutoff as the Hot badge on /admin/recipients (score >= 60). */
export const HOT_ENGAGEMENT_SCORE = 60;
const DEFAULT_COOLDOWN_DAYS = 14;

/**
 * Person fields the task decision needs. GET /people returns a default set
 * and drops anything not listed here, so assignedPondId has to be requested
 * by name or every lead looks unassigned to a pond.
 */
export const FUB_PERSON_FIELDS = "id,assignedUserId,assignedPondId";

export type FubTaskPayload = {
  personId: number;
  assignedUserId: number;
  name: string;
  type: string;
  dueDate: string;
};

export type EngagementTaskResult = {
  created: boolean;
  reason?:
    | "disabled"
    | "below_threshold"
    | "fub_not_configured"
    | "missing_contact"
    | "deduped"
    | "no_person"
    | "no_assignee"
    | "fub_error";
};

export type ResolvedPerson = { id: number; assignedUserId?: number; inPond?: boolean };

export type EngagementNotifyInfo = { userId: number; personId: number; score: number };

export type EngagementTaskDeps = {
  env: NodeJS.ProcessEnv;
  now: Date;
  claim: (token: string, cooldownDays: number) => Promise<boolean>;
  release: (token: string) => Promise<void>;
  resolvePerson: (h: Homeowner) => Promise<ResolvedPerson | null>;
  createTask: (task: FubTaskPayload) => Promise<{ ok: boolean; reason?: string }>;
  /** Next user in ENGAGEMENT_TASK_POND_USER_IDS order. Empty input returns null. */
  nextPondUser: (userIds: number[]) => Promise<number | null>;
  /** Remember who received the task. Failures must not undo a created task. */
  recordAssignee: (token: string, userId: number) => Promise<void>;
  /** Email that same user. Failures must not undo a created task. */
  notifyAssignee: (homeowner: Homeowner, info: EngagementNotifyInfo) => Promise<void>;
};

export function engagementTasksEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.ENGAGEMENT_TASK_ENABLED ?? "").trim() === "true";
}

/** Days between tasks for the same homeowner. Unset or invalid → 14. Capped at 90. */
export function engagementCooldownDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.ENGAGEMENT_TASK_COOLDOWN_DAYS ?? "").trim();
  if (!raw) return DEFAULT_COOLDOWN_DAYS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_COOLDOWN_DAYS;
  return Math.min(90, Math.floor(n));
}

/** Score that counts as Hot. Unset or invalid → 60, matching the recipients table. */
export function engagementTaskMinScore(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.ENGAGEMENT_TASK_MIN_SCORE ?? "").trim();
  if (!raw) return HOT_ENGAGEMENT_SCORE;
  const n = Number(raw);
  if (!Number.isFinite(n)) return HOT_ENGAGEMENT_SCORE;
  return Math.min(100, Math.max(1, Math.floor(n)));
}

/** FUB user id used when the rotation list is empty. Unset → no fallback. */
export function engagementTaskFallbackUserId(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = (env.ENGAGEMENT_TASK_FALLBACK_USER_ID ?? "").trim();
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

/**
 * Ordered FUB user ids for pond and unassigned leads. Blank tokens and
 * anything that is not a positive integer are dropped. Order is the
 * rotation order. Empty when the variable is unset.
 */
export function engagementTaskPondUserIds(env: NodeJS.ProcessEnv = process.env): number[] {
  const raw = (env.ENGAGEMENT_TASK_POND_USER_IDS ?? "").trim();
  if (!raw) return [];
  const ids: number[] = [];
  for (const part of raw.split(",")) {
    const n = Number(part.trim());
    if (!Number.isInteger(n) || n <= 0) continue;
    ids.push(n);
  }
  return ids;
}

/**
 * Where this lead's task goes, before the rotation counter moves.
 * Pond membership wins over assignedUserId: Follow Up Boss sets that id to
 * the pond lead agent for every lead released to a pond.
 */
export function engagementAssigneeSource(
  person: { inPond?: boolean; assignedUserId?: number },
  env: NodeJS.ProcessEnv = process.env,
): "assigned" | "rotate" | "fallback" | "none" {
  if (!person.inPond && person.assignedUserId) return "assigned";
  if (engagementTaskPondUserIds(env).length) return "rotate";
  if (engagementTaskFallbackUserId(env)) return "fallback";
  return "none";
}

/**
 * Email search for a person. List results omit pond leads unless
 * includePonds=1; GET /people/:id does not, so only this query sets it.
 */
export function fubPeopleSearchParams(email: string): URLSearchParams {
  return new URLSearchParams({
    email,
    limit: "1",
    fields: FUB_PERSON_FIELDS,
    includePonds: "1",
  });
}

/** Read assignment off a FUB person payload. Null when there is no person id. */
export function parseFubPerson(person: unknown): ResolvedPerson | null {
  if (!person || typeof person !== "object") return null;
  const record = person as Record<string, unknown>;
  const id = positiveId(record.id);
  if (!id) return null;
  const pondId = positiveId(record.assignedPondId) ?? positiveId(record.pondId);
  return {
    id,
    assignedUserId: positiveId(record.assignedUserId),
    inPond: pondId != null,
  };
}

function positiveId(value: unknown): number | undefined {
  if (typeof value === "boolean" || value == null) return undefined;
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : Number.NaN;
  if (!Number.isInteger(n) || n <= 0) return undefined;
  return n;
}

/**
 * Score as of this view. `views` is the history BEFORE the view being handled,
 * so a refresh that just crossed Hot is counted. `engagementScore` buckets by
 * age against Date.now(); `at` should be "now".
 */
export function scoreWithCurrentView(views: string[] | undefined, at: Date = new Date()): number {
  return engagementScore({ views: [...(views ?? []), at.toISOString()] } as Homeowner);
}

export function engagementTaskName(
  h: Pick<Homeowner, "firstName" | "lastName" | "address" | "city">,
  score: number,
): string {
  const who = [h.firstName, h.lastName].filter(Boolean).join(" ").trim() || "Homeowner";
  const where = [h.address, h.city].filter(Boolean).join(", ");
  const text = where
    ? `Hot homeowner: call ${who} (score ${score}) · ${where}`
    : `Hot homeowner: call ${who} (score ${score})`;
  return text.length > 240 ? `${text.slice(0, 239)}…` : text;
}

/**
 * Create one task when this view leaves the homeowner at or above the Hot
 * cutoff. `homeowner.views` must be the list from BEFORE this view was
 * recorded (the route snapshots it). Never throws.
 */
export async function maybeCreateEngagementTask(
  homeowner: Homeowner,
  deps?: Partial<EngagementTaskDeps>,
): Promise<EngagementTaskResult> {
  const env = deps?.env ?? process.env;
  const now = deps?.now ?? new Date();
  const full: EngagementTaskDeps = {
    env,
    now,
    claim: deps?.claim ?? ((token, days) => homeownerStore().claimEngagementTask(token, days)),
    release: deps?.release ?? ((token) => homeownerStore().releaseEngagementTask(token)),
    resolvePerson: deps?.resolvePerson ?? ((h) => resolveFubPerson(h, env)),
    createTask: deps?.createTask ?? ((task) => postFubTask(task, env)),
    nextPondUser: deps?.nextPondUser ?? ((userIds) => homeownerStore().nextEngagementPondUser(userIds)),
    recordAssignee:
      deps?.recordAssignee ?? ((token, userId) => homeownerStore().recordEngagementTaskAssignee(token, userId)),
    notifyAssignee:
      deps?.notifyAssignee ??
      (async (h, info) => {
        await notifyEngagementAssignee(h, info, { env });
      }),
  };
  return runEngagementTask(homeowner, full);
}

async function chooseAssignee(person: ResolvedPerson, deps: EngagementTaskDeps): Promise<number | null> {
  if (engagementAssigneeSource(person, deps.env) === "assigned") return person.assignedUserId ?? null;
  const pondIds = engagementTaskPondUserIds(deps.env);
  if (pondIds.length) {
    const id = await deps.nextPondUser(pondIds);
    return positiveId(id) ?? null;
  }
  return engagementTaskFallbackUserId(deps.env);
}

async function runEngagementTask(homeowner: Homeowner, deps: EngagementTaskDeps): Promise<EngagementTaskResult> {
  if (!engagementTasksEnabled(deps.env)) return { created: false, reason: "disabled" };

  const score = scoreWithCurrentView(homeowner.views, deps.now);
  if (score < engagementTaskMinScore(deps.env)) return { created: false, reason: "below_threshold" };

  if (!(deps.env.FUB_API_KEY ?? "").trim()) return { created: false, reason: "fub_not_configured" };
  if (!homeowner.email && !homeowner.fubPersonId) return { created: false, reason: "missing_contact" };

  const cooldown = engagementCooldownDays(deps.env);
  let claimed = false;
  try {
    claimed = await deps.claim(homeowner.token, cooldown);
  } catch {
    return { created: false, reason: "fub_error" };
  }
  if (!claimed) return { created: false, reason: "deduped" };

  const release = async () => {
    try {
      await deps.release(homeowner.token);
    } catch {
      // The next view will find the claim and wait out the cooldown. Prefer
      // that over throwing into the dashboard.
    }
  };

  let taskCreated = false;
  try {
    const person = await deps.resolvePerson(homeowner);
    if (!person?.id) {
      await release();
      return { created: false, reason: "no_person" };
    }
    const assignedUserId = await chooseAssignee(person, deps);
    if (!assignedUserId) {
      await release();
      return { created: false, reason: "no_assignee" };
    }
    const result = await deps.createTask({
      personId: person.id,
      assignedUserId,
      name: engagementTaskName(homeowner, score),
      type: "Follow Up",
      dueDate: pacificDay(deps.now),
    });
    if (!result.ok) {
      await release();
      return { created: false, reason: "fub_error" };
    }
    taskCreated = true;
    // The task is in Follow Up Boss. Recording and emailing are best-effort:
    // releasing the claim here would create a second task on the next view.
    try {
      await deps.recordAssignee(homeowner.token, assignedUserId);
    } catch {
      // The claim still holds the cooldown.
    }
    if (agentAlertsEnabled(deps.env)) {
      try {
        await deps.notifyAssignee(homeowner, { userId: assignedUserId, personId: person.id, score });
      } catch {
        // Same as above: the task already exists.
      }
    }
    return { created: true };
  } catch {
    if (!taskCreated) await release();
    return taskCreated ? { created: true } : { created: false, reason: "fub_error" };
  }
}

async function resolveFubPerson(h: Homeowner, env: NodeJS.ProcessEnv): Promise<ResolvedPerson | null> {
  const key = (env.FUB_API_KEY ?? "").trim();
  if (!key) return null;
  const headers = fubHeaders(key);
  try {
    if (h.fubPersonId) {
      const res = await fetch(
        `${FUB_BASE}/v1/people/${encodeURIComponent(h.fubPersonId)}?fields=${FUB_PERSON_FIELDS}`,
        { headers, signal: AbortSignal.timeout(8000) },
      );
      if (res.ok) {
        const parsed = parseFubPerson(await res.json());
        if (parsed) return parsed;
      }
    }
    if (!h.email) return null;
    // Pond leads are left out of GET /people unless includePonds=1. The
    // by-id request above is not filtered that way.
    const res = await fetch(`${FUB_BASE}/v1/people?${fubPeopleSearchParams(h.email).toString()}`, {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { people?: unknown[] };
    const person = Array.isArray(data?.people) ? data.people[0] : null;
    return parseFubPerson(person);
  } catch {
    return null;
  }
}

async function postFubTask(
  task: FubTaskPayload,
  env: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; reason?: string }> {
  const key = (env.FUB_API_KEY ?? "").trim();
  if (!key) return { ok: false, reason: "fub_not_configured" };
  try {
    const res = await fetch(`${FUB_BASE}/v1/tasks`, {
      method: "POST",
      headers: fubHeaders(key, { "Content-Type": "application/json" }),
      body: JSON.stringify(task),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { ok: false, reason: `fub_${res.status}` };
    return { ok: true };
  } catch {
    return { ok: false, reason: "fub_error" };
  }
}
