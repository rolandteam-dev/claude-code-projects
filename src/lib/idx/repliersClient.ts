/**
 * Shared Repliers HTTP client. Every listings / estimates call goes through
 * here so visitor traffic always carries the firewall header, background
 * jobs use the background key, responses are never cached, and 403/429/404
 * are never retried.
 */
import { repliersForwardedForHeader } from "./repliersHeaders";
import { repliersAuthForRequest } from "./repliersTraffic";
import { RepliersHttpError, retryAfterSeconds } from "./repliersErrors";

export const REPLIERS_API_BASE = "https://api.repliers.io";

export type RepliersFetchResult = {
  ok: boolean;
  status: number;
  body: string;
  retryAfter: string | null;
  json: unknown;
};

function parseJson(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function repliersRequest(
  path: string,
  init: { method?: string; body?: string } = {},
): Promise<RepliersFetchResult> {
  const { key, traffic } = await repliersAuthForRequest();
  if (!key) {
    return { ok: false, status: 0, body: "REPLIERS_API_KEY is not set", retryAfter: null, json: null };
  }

  const headers: Record<string, string> = {
    "REPLIERS-API-KEY": key,
    "Content-Type": "application/json",
  };
  if (traffic.kind === "user") {
    Object.assign(headers, repliersForwardedForHeader(traffic.ip));
  }

  const res = await fetch(`${REPLIERS_API_BASE}${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body,
    cache: "no-store",
  });
  const body = await res.text();
  return {
    ok: res.ok,
    status: res.status,
    body,
    retryAfter: retryAfterSeconds(res.headers.get("retry-after")),
    json: parseJson(body),
  };
}

/** Throw a typed error for non-OK responses. Callers decide 404 vs throttle. */
export async function repliersJson(path: string, init?: { method?: string; body?: string }): Promise<unknown> {
  const res = await repliersRequest(path, init);
  if (!res.ok) {
    throw new RepliersHttpError({
      status: res.status,
      body: res.body,
      retryAfter: res.retryAfter,
      path,
    });
  }
  return res.json;
}

export function lastPageCount(count: number, resultsPerPage: number, numPages?: number): number {
  if (Number.isFinite(numPages) && (numPages as number) > 0) return Math.floor(numPages as number);
  if (!Number.isFinite(count) || count <= 0) return 1;
  const per = Math.max(1, resultsPerPage);
  return Math.max(1, Math.ceil(count / per));
}

export function pageNumFor(offset: number, limit: number): number {
  const size = Math.max(1, limit);
  return Math.floor(Math.max(0, offset) / size) + 1;
}

/** Refuse to build a request whose page is past the known last page. */
export function assertPageInRange(pageNum: number, lastPage: number | undefined): boolean {
  if (lastPage == null) return pageNum >= 1;
  return pageNum >= 1 && pageNum <= lastPage;
}
