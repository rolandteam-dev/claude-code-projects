/**
 * "Update Home Details" Follow Up Boss task.
 *
 * The dashboard buttons "Edit home facts" and "These details need updating"
 * post a Seller Inquiry tagged `Update Home Facts` through /api/lead. This
 * repo does not name a task "Lead Wants to Update Home Details" — that item
 * is created by a Follow Up Boss action plan (or an older Fello automation)
 * and Follow Up Boss assigns it to the person's assigned user. Pond leads
 * still carry assignedUserId (the pond's lead agent), so the plan hands the
 * item to that agent.
 *
 * This module creates, or reassigns, that task so Resty and Karen V handle
 * every one of these, not only pond leads. It uses ENGAGEMENT_TASK_POND_USER_IDS
 * and its own counter (homeowner_details_rotation). A Follow Up Boss action
 * plan that still runs will keep making a second copy for the assigned agent;
 * that plan has to be turned off in Follow Up Boss.
 */
import { FUB_BASE, fubHeaders } from "./fubMap";
import { homeownerStore, pacificDay } from "./store";

export const DETAILS_TAG = "Update Home Facts";
export const DETAILS_TASK_NAME = "Lead Wants to Update Home Details";
const PERSON_FIELDS = "id,assignedUserId,assignedPondId";

export type DetailsTaskResult = {
  created: boolean;
  reassigned: boolean;
  reason?: "not-details" | "fub-not-configured" | "no-rotation" | "no-person" | "already-on-rotation" | "fub-error";
};

export type OpenDetailsTask = { id: number; assignedUserId?: number };

export type DetailsTaskDeps = {
  env: NodeJS.ProcessEnv;
  now: Date;
  findPersonId: (lead: { email?: string; phone?: string }) => Promise<number | null>;
  findOpenTask: (personId: number) => Promise<OpenDetailsTask | null>;
  nextUser: (userIds: number[]) => Promise<number | null>;
  createTask: (task: { personId: number; assignedUserId: number; name: string; dueDate: string }) => Promise<boolean>;
  reassignTask: (taskId: number, assignedUserId: number) => Promise<boolean>;
};

export function isDetailsUpdate(tags: string[]): boolean {
  return tags.some((tag) => tag.trim().toLowerCase() === DETAILS_TAG.toLowerCase());
}

/** Pond-user ring. Same CSV as the hot-engagement tasks and the alert emails. */
export function detailsRotationIds(env: NodeJS.ProcessEnv = process.env): number[] {
  const raw = (env.ENGAGEMENT_TASK_POND_USER_IDS ?? "").trim();
  if (!raw) return [];
  const ids: number[] = [];
  for (const part of raw.split(",")) {
    const n = Number(part.trim());
    if (Number.isInteger(n) && n > 0) ids.push(n);
  }
  return ids;
}

export function detailsTaskName(address?: string): string {
  const text = address?.trim() ? `${DETAILS_TASK_NAME}: ${address.trim()}` : DETAILS_TASK_NAME;
  return text.length > 240 ? `${text.slice(0, 239)}…` : text;
}

export function isDetailsTaskName(name: string): boolean {
  return name.trim().toLowerCase().startsWith(DETAILS_TASK_NAME.toLowerCase());
}

export async function maybeCreateDetailsTask(
  lead: { email?: string; phone?: string; address?: string; tags: string[] },
  deps?: Partial<DetailsTaskDeps>,
): Promise<DetailsTaskResult> {
  const env = deps?.env ?? process.env;
  const full: DetailsTaskDeps = {
    env,
    now: deps?.now ?? new Date(),
    findPersonId: deps?.findPersonId ?? ((who) => findPersonId(who, env)),
    findOpenTask: deps?.findOpenTask ?? ((personId) => findOpenTask(personId, env)),
    nextUser: deps?.nextUser ?? ((ids) => homeownerStore().nextDetailsPondUser(ids)),
    createTask: deps?.createTask ?? ((task) => createTask(task, env)),
    reassignTask: deps?.reassignTask ?? ((taskId, userId) => reassignTask(taskId, userId, env)),
  };
  return run(lead, full);
}

async function run(
  lead: { email?: string; phone?: string; address?: string; tags: string[] },
  deps: DetailsTaskDeps,
): Promise<DetailsTaskResult> {
  if (!isDetailsUpdate(lead.tags)) return { created: false, reassigned: false, reason: "not-details" };
  if (!(deps.env.FUB_API_KEY ?? "").trim()) return { created: false, reassigned: false, reason: "fub-not-configured" };
  const ids = detailsRotationIds(deps.env);
  if (!ids.length) return { created: false, reassigned: false, reason: "no-rotation" };

  let personId: number | null = null;
  try {
    personId = await deps.findPersonId({ email: lead.email, phone: lead.phone });
  } catch {
    return { created: false, reassigned: false, reason: "fub-error" };
  }
  if (!personId) return { created: false, reassigned: false, reason: "no-person" };

  let open: OpenDetailsTask | null = null;
  try {
    open = await deps.findOpenTask(personId);
  } catch {
    return { created: false, reassigned: false, reason: "fub-error" };
  }

  const ring = new Set(ids);
  if (open?.assignedUserId && ring.has(open.assignedUserId)) {
    return { created: false, reassigned: false, reason: "already-on-rotation" };
  }

  let userId: number | null = null;
  try {
    userId = await deps.nextUser(ids);
  } catch {
    return { created: false, reassigned: false, reason: "fub-error" };
  }
  if (!userId) return { created: false, reassigned: false, reason: "no-rotation" };

  try {
    if (open) {
      const ok = await deps.reassignTask(open.id, userId);
      return ok
        ? { created: false, reassigned: true }
        : { created: false, reassigned: false, reason: "fub-error" };
    }
    const ok = await deps.createTask({
      personId,
      assignedUserId: userId,
      name: detailsTaskName(lead.address),
      dueDate: pacificDay(deps.now),
    });
    return ok ? { created: true, reassigned: false } : { created: false, reassigned: false, reason: "fub-error" };
  } catch {
    return { created: false, reassigned: false, reason: "fub-error" };
  }
}

function positiveId(value: unknown): number | undefined {
  if (typeof value === "boolean" || value == null) return undefined;
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : Number.NaN;
  if (!Number.isInteger(n) || n <= 0) return undefined;
  return n;
}

async function findPersonId(
  lead: { email?: string; phone?: string },
  env: NodeJS.ProcessEnv,
): Promise<number | null> {
  const email = lead.email?.trim();
  if (email) {
    const id = await searchPerson("email", email, env);
    if (id) return id;
  }
  const phone = lead.phone?.trim();
  if (phone) return searchPerson("phone", phone, env);
  return null;
}

async function searchPerson(kind: "email" | "phone", value: string, env: NodeJS.ProcessEnv): Promise<number | null> {
  const key = (env.FUB_API_KEY ?? "").trim();
  if (!key) return null;
  const params = new URLSearchParams({
    [kind]: value,
    limit: "1",
    fields: PERSON_FIELDS,
    includePonds: "1",
  });
  const res = await fetch(`${FUB_BASE}/v1/people?${params}`, {
    headers: fubHeaders(key),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { people?: Array<{ id?: unknown }> };
  const person = Array.isArray(data.people) ? data.people[0] : null;
  return positiveId(person?.id) ?? null;
}

async function findOpenTask(personId: number, env: NodeJS.ProcessEnv): Promise<OpenDetailsTask | null> {
  const key = (env.FUB_API_KEY ?? "").trim();
  if (!key) return null;
  const params = new URLSearchParams({
    personId: String(personId),
    isCompleted: "false",
    limit: "100",
  });
  const res = await fetch(`${FUB_BASE}/v1/tasks?${params}`, {
    headers: fubHeaders(key),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`fub_${res.status}`);
  const data = (await res.json()) as { tasks?: unknown[] };
  const tasks = Array.isArray(data.tasks) ? data.tasks : [];
  for (const task of tasks) {
    if (!task || typeof task !== "object") continue;
    const record = task as { id?: unknown; name?: unknown; assignedUserId?: unknown };
    if (typeof record.name !== "string" || !isDetailsTaskName(record.name)) continue;
    const id = positiveId(record.id);
    if (!id) continue;
    return { id, assignedUserId: positiveId(record.assignedUserId) };
  }
  return null;
}

async function createTask(
  task: { personId: number; assignedUserId: number; name: string; dueDate: string },
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const key = (env.FUB_API_KEY ?? "").trim();
  if (!key) return false;
  const res = await fetch(`${FUB_BASE}/v1/tasks`, {
    method: "POST",
    headers: fubHeaders(key, { "Content-Type": "application/json" }),
    body: JSON.stringify({ ...task, type: "Follow Up" }),
    signal: AbortSignal.timeout(8000),
  });
  return res.ok;
}

async function reassignTask(taskId: number, assignedUserId: number, env: NodeJS.ProcessEnv): Promise<boolean> {
  const key = (env.FUB_API_KEY ?? "").trim();
  if (!key) return false;
  const res = await fetch(`${FUB_BASE}/v1/tasks/${taskId}`, {
    method: "PUT",
    headers: fubHeaders(key, { "Content-Type": "application/json" }),
    body: JSON.stringify({ assignedUserId }),
    signal: AbortSignal.timeout(8000),
  });
  return res.ok;
}
