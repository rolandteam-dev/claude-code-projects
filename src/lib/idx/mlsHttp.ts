/**
 * Shared Repliers listing fetch for the daily reports. Failures are logged
 * with status and a short body snippet. The API key is a header, never part
 * of the URL or the log line.
 */
import { lastPageCount, repliersRequest } from "./repliersClient";
import { isPageNumError } from "./repliersErrors";
import { repliersBackgroundApiKey, repliersUserApiKey } from "./repliersTraffic";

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
  | { ok: true; rows: Record<string, unknown>[]; count: number; lastPage: number }
  | { ok: false; warning: string; pageNumRejected?: boolean };

export function mlsApiKey(): string | undefined {
  return repliersUserApiKey() || repliersBackgroundApiKey();
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export async function fetchMlsPage(key: string, params: URLSearchParams, label: string): Promise<MlsPage> {
  void key; // auth is resolved by the shared client (background vs visitor).
  const pageNum = Number(params.get("pageNum") ?? "1");
  const per = Number(params.get("resultsPerPage") ?? String(MLS_PAGE_SIZE));
  let res;
  try {
    res = await repliersRequest(`/listings?${params.toString()}`);
  } catch (error) {
    const message = `[mls] ${label} failed: ${String(error).slice(0, 240)}`;
    console.error(message);
    return { ok: false, warning: message };
  }
  if (!res.ok) {
    const warning = logMlsFailure(label, res.status, res.body);
    return { ok: false, warning, pageNumRejected: isPageNumError(res.status, res.body) };
  }
  try {
    const data: any = res.json;
    const rows: any[] = Array.isArray(data?.listings) ? data.listings : [];
    const count = Number(data?.count ?? data?.numResults ?? rows.length);
    const numPages = Number(data?.numPages);
    const lastPage = lastPageCount(
      Number.isFinite(count) ? count : rows.length,
      Number.isFinite(per) && per > 0 ? per : MLS_PAGE_SIZE,
      Number.isFinite(numPages) ? numPages : undefined,
    );
    if (Number.isFinite(pageNum) && pageNum > lastPage) {
      return { ok: true, rows: [], count: Number.isFinite(count) ? count : 0, lastPage };
    }
    return { ok: true, rows, count: Number.isFinite(count) ? count : rows.length, lastPage };
  } catch {
    return { ok: false, warning: logMlsFailure(label, res.status, res.body || "invalid JSON") };
  }
}
/* eslint-enable @typescript-eslint/no-explicit-any */
