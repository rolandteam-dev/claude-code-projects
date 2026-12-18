/**
 * Follow Up Boss HTTP client for Ruuster and any later shared caller.
 *
 * Writes (POST, PUT, PATCH, DELETE) do nothing unless ENGINE_FUB_WRITES_ENABLED
 * is exactly "true". Reads retry on 429 and on 5xx. Writes retry only on 429,
 * because a 5xx may already have been applied. Backoff reuses the existing
 * Retry-After helper. Response bodies are never logged.
 */
import { FUB_BASE, fubHeaders } from "@/lib/homeowners/fubMap";
import { resolveFubBase, retryWaitMs } from "@/lib/fubSourceFix/run";

export type FubMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type FubExchangeResult =
  | { ok: true; status: number; body: unknown }
  | { ok: false; status: number; reason: string };

const WRITE_METHODS = new Set<FubMethod>(["POST", "PUT", "PATCH", "DELETE"]);

export function engineFubWritesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ENGINE_FUB_WRITES_ENABLED === "true";
}

function allowedUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    const allowed = resolveFubBase(url.origin);
    if (url.origin !== allowed) return null;
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

async function drain(res: Response): Promise<void> {
  try {
    await res.text();
  } catch {
    // Status was already recorded. A body we cannot read is not logged.
  }
}

async function readSuccess(res: Response): Promise<FubExchangeResult> {
  const text = await res.text().catch(() => "");
  if (!text) return { ok: true, status: res.status, body: null };
  try {
    return { ok: true, status: res.status, body: JSON.parse(text) as unknown };
  } catch {
    // The raw body stays out of the reason so a contact cannot leak into logs.
    return { ok: false, status: res.status, reason: "bad-json" };
  }
}

/**
 * One Follow Up Boss call. `fetchImpl` and `sleep` exist so tests never touch
 * the network or a real timer.
 */
export async function fubExchange(args: {
  method: FubMethod;
  url: string;
  apiKey: string;
  body?: unknown;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  nowMs?: () => number;
}): Promise<FubExchangeResult> {
  const write = WRITE_METHODS.has(args.method);
  if (write && !engineFubWritesEnabled(args.env ?? process.env)) {
    return { ok: false, status: 0, reason: "writes-disabled" };
  }
  const url = allowedUrl(args.url);
  if (!url) return { ok: false, status: 0, reason: "refused-url" };
  if (!args.apiKey.trim()) return { ok: false, status: 0, reason: "not-configured" };

  const fetchImpl = args.fetchImpl ?? fetch;
  const sleep = args.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxRetries = args.maxRetries ?? 5;
  const nowMs = args.nowMs ?? Date.now;
  const headers = fubHeaders(args.apiKey, write ? { "Content-Type": "application/json" } : undefined);
  const initBody = write && args.body !== undefined ? JSON.stringify(args.body) : undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let res: Response;
    try {
      res = await fetchImpl(url.toString(), {
        method: args.method,
        headers,
        body: initBody,
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      if (!write && attempt < maxRetries) {
        await sleep(retryWaitMs(null, attempt, nowMs()));
        continue;
      }
      return { ok: false, status: 0, reason: "network" };
    }

    const retry =
      attempt < maxRetries && (res.status === 429 || (!write && res.status >= 500));
    if (retry) {
      const wait = retryWaitMs(res.headers.get("retry-after"), attempt, nowMs());
      await drain(res);
      await sleep(wait);
      continue;
    }

    if (!res.ok) {
      await drain(res);
      return { ok: false, status: res.status, reason: `fub_${res.status}` };
    }
    return readSuccess(res);
  }
  return { ok: false, status: 0, reason: "retries-exhausted" };
}

/** Origin used when a caller passes a path instead of a full URL. */
export function fubApiOrigin(explicit?: string): string {
  return resolveFubBase(explicit || FUB_BASE);
}
