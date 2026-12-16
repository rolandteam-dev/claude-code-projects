/**
 * Shared Repliers listing fetch for the daily reports. Failures are logged
 * with status and a short body snippet. The API key is a header, never part
 * of the URL or the log line.
 */
const API_BASE = "https://api.repliers.io";

export const MLS_MAX_PAGES = 30;
export const MLS_PAGE_SIZE = 100;

export function mlsErrorSnippet(text: string): string {
  return text
    .replace(/REPLIERS-API-KEY["']?\s*[:=]\s*["']?[^\s"']+/gi, "REPLIERS-API-KEY=[redacted]")
    .replace(/\b(sk_live|sk_test|whsec)_[A-Za-z0-9]+/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

export function logMlsFailure(label: string, status: number, body: string): string {
  const message = `[mls] ${label} failed: HTTP ${status} ${mlsErrorSnippet(body)}`.trim();
  console.error(message);
  return message;
}

export type MlsPage =
  | { ok: true; rows: Record<string, unknown>[]; count: number }
  | { ok: false; warning: string };

/* eslint-disable @typescript-eslint/no-explicit-any */
export async function fetchMlsPage(key: string, params: URLSearchParams, label: string): Promise<MlsPage> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/listings?${params.toString()}`, {
      headers: { "REPLIERS-API-KEY": key, "Content-Type": "application/json" },
      next: { revalidate: 1800 },
    });
  } catch (error) {
    const message = `[mls] ${label} failed: ${String(error).slice(0, 240)}`;
    console.error(message);
    return { ok: false, warning: message };
  }
  const text = await res.text();
  if (!res.ok) return { ok: false, warning: logMlsFailure(label, res.status, text) };
  try {
    const data: any = JSON.parse(text);
    const rows: any[] = Array.isArray(data?.listings) ? data.listings : [];
    const count = Number(data?.count ?? data?.numResults ?? rows.length);
    return { ok: true, rows, count: Number.isFinite(count) ? count : rows.length };
  } catch {
    return { ok: false, warning: logMlsFailure(label, res.status, text || "invalid JSON") };
  }
}
/* eslint-enable @typescript-eslint/no-explicit-any */
