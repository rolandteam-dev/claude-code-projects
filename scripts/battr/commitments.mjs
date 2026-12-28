/**
 * The upcoming task / appointment hold (Mike, 10 Dec 2026).
 *
 *   "if there's a future appt or pending task we can use that and not sweep or
 *    nudge. but it needs to be a future task/appt or dated for today... any
 *    overdue tasks and appts do not count"
 *
 * A lead whose agent has the next step on the calendar is not neglected, whatever
 * the call log says. So before anything is done with an at-risk or neglected lead,
 * on ANY list (the team lists, Appointment Set, blank-timeframe Nurture / Spoke,
 * and the live-stage client lists),
 * the run asks Follow Up Boss for:
 *
 *   - open tasks (not completed) due TODAY or later, and
 *   - appointments starting TODAY or later (cancelled ones do not count),
 *
 * where "today" is the audit day in Pacific time. A lead with either is HELD:
 * not nudged, not swept, not escalated, and listed in the report with the task or
 * appointment date. Overdue open tasks, past appointments and completed tasks do
 * NOT hold a lead.
 *
 * Two bulk reads, not one per lead. If either read fails, every lead the night
 * would have acted on is held — "no data" is never "no commitment" — and the
 * report says why.
 *
 * Pure apart from loadCommitments, which only issues GETs.
 */
import { ptDate, DAY_MS } from "./classify.mjs";

/** The Pacific day a task is due: its timed due instant if it has one, else its date. */
export function taskDueDay(task) {
  if (task?.dueDateTime) {
    const d = new Date(task.dueDateTime);
    if (!Number.isNaN(d.getTime())) return ptDate(d);
  }
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(task?.dueDate ?? ""));
  return m ? m[1] : null;
}

export const isTaskCompleted = (task) =>
  Boolean(task?.completed) || task?.isCompleted === true || task?.isCompleted === 1 || task?.isCompleted === "1" || /^(completed|done)$/i.test(String(task?.status ?? ""));

/** An open task holds a lead when it is due on the audit day or later. */
export function taskHolds(task, todayYmd) {
  if (!task || isTaskCompleted(task)) return false;
  const due = taskDueDay(task);
  return Boolean(due) && due >= todayYmd;
}

/** The Pacific day an appointment starts. */
export function appointmentDay(appt) {
  const d = new Date(appt?.start ?? "");
  return Number.isNaN(d.getTime()) ? null : ptDate(d);
}

export const isAppointmentCancelled = (appt) =>
  /cancel/i.test(String(appt?.outcome ?? "")) || /cancel/i.test(String(appt?.status ?? ""));

/** An appointment holds a lead when it starts on the audit day or later and is not cancelled. */
export function appointmentHolds(appt, todayYmd) {
  if (!appt || isAppointmentCancelled(appt)) return false;
  const day = appointmentDay(appt);
  return Boolean(day) && day >= todayYmd;
}

/** The leads an appointment is with: invitees that are people, not users. */
export const appointmentPersonIds = (appt) =>
  [...new Set((appt?.invitees ?? []).map((i) => Number(i?.personId)).filter((id) => Number.isFinite(id) && id > 0))];

/**
 * Index tonight's commitments by person. Pure: rows in, index out.
 * { failed: null | string, byPerson: Map<personId, { tasks: [{id, due}], appointments: [{id, day}] }>, tasksRead, appointmentsRead }
 */
export function indexCommitments({ tasks = [], appointments = [], todayYmd, failed = null }) {
  const byPerson = new Map();
  const slot = (id) => {
    if (!byPerson.has(id)) byPerson.set(id, { tasks: [], appointments: [] });
    return byPerson.get(id);
  };
  for (const t of tasks) {
    const pid = Number(t?.personId);
    if (!Number.isFinite(pid) || pid <= 0 || !taskHolds(t, todayYmd)) continue;
    slot(pid).tasks.push({ id: t.id, due: taskDueDay(t) });
  }
  for (const a of appointments) {
    if (!appointmentHolds(a, todayYmd)) continue;
    for (const pid of appointmentPersonIds(a)) slot(pid).appointments.push({ id: a.id, day: appointmentDay(a) });
  }
  for (const v of byPerson.values()) {
    v.tasks.sort((a, b) => a.due.localeCompare(b.due));
    v.appointments.sort((a, b) => a.day.localeCompare(b.day));
  }
  return { failed, byPerson, todayYmd, tasksRead: tasks.length, appointmentsRead: appointments.length };
}

/**
 * Why this lead is held tonight, or null if it is not.
 * A failed read holds every lead: nothing is acted on a guess.
 */
export function commitmentHold(personId, index) {
  if (!index) return null;
  if (index.failed) return { kind: "lookup_failed", reason: `task/appointment lookup failed (${index.failed}) — held, not acted on a guess` };
  const c = index.byPerson.get(Number(personId));
  if (!c) return null;
  const task = c.tasks[0];
  const appt = c.appointments[0];
  if (task && (!appt || task.due <= appt.day)) {
    return { kind: "task", date: task.due, reason: `open task due ${task.due}${task.due === index.todayYmd ? " (today)" : ""}` };
  }
  return { kind: "appointment", date: appt.day, reason: `appointment on ${appt.day}${appt.day === index.todayYmd ? " (today)" : ""}` };
}

const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/**
 * Two bulk GETs. The windows start a day early (UTC vs Pacific) and every row is
 * judged in Pacific time by indexCommitments, so the filter can only widen the read.
 */
export async function loadCommitments(fub, todayYmd, { log = () => {}, horizonDays = 730 } = {}) {
  const from = addDays(todayYmd, -1);
  let tasks = [];
  let appointments = [];
  const failures = [];
  try {
    tasks = await fub.openTasksDueFrom(from);
  } catch (err) {
    failures.push(`tasks: ${err.message}`);
  }
  try {
    appointments = await fub.appointmentsBetween(`${from}T00:00:00Z`, `${addDays(todayYmd, horizonDays)}T23:59:59Z`);
  } catch (err) {
    failures.push(`appointments: ${err.message}`);
  }
  const index = indexCommitments({ tasks, appointments, todayYmd, failed: failures.length ? failures.join("; ") : null });
  log(
    index.failed
      ? `  UPCOMING TASK/APPOINTMENT LOOKUP FAILED (${index.failed}) — every lead that would be acted on is held tonight`
      : `  upcoming commitments: ${tasks.length} open task(s) read, ${appointments.length} appointment(s) read → ${index.byPerson.size} lead(s) with a task or appointment today or later`
  );
  return index;
}
