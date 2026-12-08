/**
 * Hot-engagement Follow Up Boss task.
 *
 * The recipients table paints "Hot · 100" from `engagementScore`, but that
 * number is display-only. The dashboard view route records the view and, on
 * the first view of the day, posts a Follow Up Boss *event*. It never creates
 * a task, and the only email alert (repeat viewer, exactly 3 distinct days in
 * 7) is off unless AGENT_ALERTS_ENABLED or AGENT_ALERT_TO is set. A homeowner
 * can sit at Hot 100 — three views in a week, even on the same day — and
 * nobody is assigned a call.
 *
 * This module closes that gap: when a view pushes the score to the same Hot
 * cutoff the table uses (60), create one Follow Up Boss task for the assigned
 * agent. OFF unless ENGAGEMENT_TASK_ENABLED is exactly "true". Deduped to one
 * task per homeowner per cooldown (default 14 days). A Follow Up Boss error
 * releases the claim so the next view can retry, and never throws.
 */
import { FUB_BASE, fubHeaders } from "./fubMap";
import { homeownerStore, engagementScore, pacificDay, type Homeowner } from "./store";

/** Same cutoff as the Hot badge on /admin/recipients (score >= 60). */
export const HOT_ENGAGEMENT_SCORE = 60;
const DEFAULT_COOLDOWN_DAYS = 14;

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

type ResolvedPerson = { id: number; assignedUserId?: number };

export type EngagementTaskDeps = {
  env: NodeJS.ProcessEnv;
  now: Date;
  claim: (token: string, cooldownDays: number) => Promise<boolean>;
  release: (token: string) => Promise<void>;
  resolvePerson: (h: Homeowner) => Promise<ResolvedPerson | null>;
  createTask: (task: FubTaskPayload) => Promise<{ ok: boolean; reason?: string }>;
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

/** FUB user id used when the person has no assigned agent. Unset → no fallback. */
export function engagementTaskFallbackUserId(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = (env.ENGAGEMENT_TASK_FALLBACK_USER_ID ?? "").trim();
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return null;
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
  };
  return runEngagementTask(homeowner, full);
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

  try {
    const person = await deps.resolvePerson(homeowner);
    if (!person?.id) {
      await release();
      return { created: false, reason: "no_person" };
    }
    const assignedUserId = person.assignedUserId || engagementTaskFallbackUserId(deps.env) || 0;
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
    return { created: true };
  } catch {
    await release();
    return { created: false, reason: "fub_error" };
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
async function resolveFubPerson(h: Homeowner, env: NodeJS.ProcessEnv): Promise<ResolvedPerson | null> {
  const key = (env.FUB_API_KEY ?? "").trim();
  if (!key) return null;
  const headers = fubHeaders(key);
  const fields = "id,assignedUserId";
  try {
    if (h.fubPersonId) {
      const res = await fetch(
        `${FUB_BASE}/v1/people/${encodeURIComponent(h.fubPersonId)}?fields=${fields}`,
        { headers, signal: AbortSignal.timeout(8000) },
      );
      if (res.ok) {
        const person: any = await res.json();
        const parsed = parsePerson(person);
        if (parsed) return parsed;
      }
    }
    if (!h.email) return null;
    const q = new URLSearchParams({ email: h.email, limit: "1", fields });
    const res = await fetch(`${FUB_BASE}/v1/people?${q.toString()}`, {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data: any = await res.json();
    const person = Array.isArray(data?.people) ? data.people[0] : null;
    return parsePerson(person);
  } catch {
    return null;
  }
}

function parsePerson(person: any): ResolvedPerson | null {
  const id = Number(person?.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  const uid = Number(person?.assignedUserId);
  return {
    id,
    assignedUserId: Number.isInteger(uid) && uid > 0 ? uid : undefined,
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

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
