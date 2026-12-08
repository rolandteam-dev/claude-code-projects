/**
 * Homeowner-site events → Grokbot (`POST {GROKBOT_EVENTS_URL}/events`).
 *
 * Off unless GROKBOT_WEBHOOK_ENABLED is exactly "true" and both
 * GROKBOT_EVENTS_URL and GROKBOT_WEBHOOK_SECRET are set. The body is only
 * the idempotency key, the event name, and a Follow Up Boss id (or a phone
 * when there is no id). Dollar amounts and value/price/amount/equity/AVM
 * fields are never sent — Grokbot rejects them.
 *
 * Callers may await this. It times out quickly, logs failures, and never throws.
 */
import { createHmac } from "crypto";

export const GROK_EVENTS = [
  "list_with_us",
  "cash_offer_form",
  "cash_offer_dashboard",
  "requested_cma",
  "equity_calculator",
  "update_home_details",
  "home_value_signup",
  "home_value_repeat",
] as const;

export type GrokEvent = (typeof GROK_EVENTS)[number];

const ALLOWED_KEYS = new Set(["idempotency_key", "event", "fub_person_id", "phone"]);
const FORBIDDEN_KEY = /value|price|amount|equity|avm/i;

export type GrokbotTarget = {
  event: GrokEvent;
  fubPersonId?: string | null;
  phone?: string | null;
  /** Stable piece of the idempotency key: a record id, or a calendar day. */
  sourceId: string;
};

export function grokbotEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GROKBOT_WEBHOOK_ENABLED === "true";
}

/** Hex HMAC-SHA256 of the exact raw body. */
export function grokbotSignature(rawBody: string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

export function grokbotIdempotencyKey(event: GrokEvent, who: string, sourceId: string): string {
  const id = who.trim() || "none";
  const source = sourceId.trim() || "none";
  return `rtello:${event}:${id}:${source}`;
}

/**
 * Highest-intent event for a `/api/lead` submission. Buyer, financing, and
 * other tags have no Grokbot event. Cash Offer on this route is the dashboard
 * button; the public form uses cash_offer_form from its own route.
 */
export function eventForLeadTags(tags: string[]): GrokEvent | null {
  const set = new Set(tags.map((tag) => tag.trim().toLowerCase()));
  if (set.has("list with us")) return "list_with_us";
  if (set.has("cash offer")) return "cash_offer_dashboard";
  if (set.has("requested cma")) return "requested_cma";
  if (set.has("equity calculator")) return "equity_calculator";
  if (set.has("update home facts")) return "update_home_details";
  return null;
}

/** Repeat-viewer day (3+ distinct days in the window) or a hot score. Not a plain open. */
export function shouldNotifyHomeValueRepeat(input: { repeatDays: number; score: number; hotAt: number }): boolean {
  return input.repeatDays >= 3 || input.score >= input.hotAt;
}

/** Person id from a Follow Up Boss events response, when it includes one. */
export function fubPersonIdFromEvent(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const record = body as { personId?: unknown; person?: { id?: unknown } };
  const raw = record.person?.id ?? record.personId;
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return String(raw);
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return raw.trim();
  return undefined;
}

export function buildGrokbotBody(input: GrokbotTarget): { raw: string; json: Record<string, string> } | null {
  const fub = (input.fubPersonId ?? "").trim();
  const phone = (input.phone ?? "").replace(/[^\d+]/g, "");
  if (!fub && !phone) return null;
  const who = fub || phone;
  const json: Record<string, string> = {
    idempotency_key: grokbotIdempotencyKey(input.event, who, input.sourceId),
    event: input.event,
  };
  if (fub) json.fub_person_id = fub;
  else json.phone = phone;
  for (const key of Object.keys(json)) {
    if (!ALLOWED_KEYS.has(key) || FORBIDDEN_KEY.test(key)) {
      throw new Error(`grokbot payload refused key ${key}`);
    }
    if (json[key].includes("$")) throw new Error("grokbot payload refused a dollar amount");
  }
  return { raw: JSON.stringify(json), json };
}

type NotifyDeps = {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  timeoutMs?: number;
  log?: (message: string) => void;
};

/**
 * POST one event. Returns without throwing. Does nothing when the flag is off
 * or the URL/secret are missing. A short timeout keeps a slow Grokbot from
 * holding the page.
 */
export async function notifyGrokbot(input: GrokbotTarget, deps?: NotifyDeps): Promise<void> {
  const env = deps?.env ?? process.env;
  const log = deps?.log ?? ((message: string) => console.error(message));
  try {
    if (!grokbotEnabled(env)) return;
    const secret = (env.GROKBOT_WEBHOOK_SECRET ?? "").trim();
    const base = (env.GROKBOT_EVENTS_URL ?? "").trim().replace(/\/$/, "");
    if (!secret || !base) {
      log("grokbot event skipped: URL or secret missing");
      return;
    }
    const built = buildGrokbotBody(input);
    if (!built) {
      log(`grokbot event skipped: no person id or phone for ${input.event}`);
      return;
    }
    const timeoutMs = deps?.timeoutMs ?? 2000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await (deps?.fetch ?? fetch)(`${base}/events`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Event-Signature": grokbotSignature(built.raw, secret),
        },
        body: built.raw,
        signal: controller.signal,
      });
      if (!res.ok) log(`grokbot event failed: ${input.event} status ${res.status}`);
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    log(`grokbot event error: ${input.event} ${e instanceof Error ? e.message : "error"}`);
  }
}
