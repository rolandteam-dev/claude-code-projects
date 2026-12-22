/**
 * Distinguishes live visitor traffic from background jobs for Repliers.
 *
 * End-user requests (people, bots, staff tools) use REPLIERS_API_KEY and
 * forward the real client IP. Scheduled jobs, webhooks, and health-style
 * work use REPLIERS_BACKGROUND_API_KEY when set, otherwise fall back to
 * REPLIERS_API_KEY so a deploy without the new var keeps working. Background
 * calls never send x-repliers-forwarded-for.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { extractClientIp } from "./repliersHeaders";

export type RepliersTraffic =
  | { kind: "background" }
  | { kind: "user"; ip: string };

const store = new AsyncLocalStorage<RepliersTraffic>();

export function runAsBackgroundRepliers<T>(fn: () => Promise<T>): Promise<T> {
  return store.run({ kind: "background" }, fn);
}

export function runAsUserRepliers<T>(ip: string, fn: () => Promise<T>): Promise<T> {
  return store.run({ kind: "user", ip }, fn);
}

export function currentRepliersTraffic(): RepliersTraffic | undefined {
  return store.getStore();
}

/** Live visitor key. Never used for background jobs when a background key exists. */
export function repliersUserApiKey(): string | undefined {
  const key = process.env.REPLIERS_API_KEY?.trim();
  return key || undefined;
}

/**
 * Background key, falling back to the visitor key so production does not
 * break on deploy before REPLIERS_BACKGROUND_API_KEY is configured.
 */
export function repliersBackgroundApiKey(): string | undefined {
  const background = process.env.REPLIERS_BACKGROUND_API_KEY?.trim();
  if (background) return background;
  return repliersUserApiKey();
}

/** True when either the visitor key or the background key is present. */
export function repliersAnyApiKey(): string | undefined {
  return repliersUserApiKey() || process.env.REPLIERS_BACKGROUND_API_KEY?.trim() || undefined;
}

export async function resolveRepliersTraffic(): Promise<RepliersTraffic> {
  const stored = store.getStore();
  if (stored) return stored;
  try {
    const { headers } = await import("next/headers");
    const h = await headers();
    return { kind: "user", ip: extractClientIp(h) };
  } catch {
    return { kind: "user", ip: "" };
  }
}

export async function repliersAuthForRequest(): Promise<{
  key: string | undefined;
  traffic: RepliersTraffic;
}> {
  const traffic = await resolveRepliersTraffic();
  const key = traffic.kind === "background" ? repliersBackgroundApiKey() : repliersUserApiKey();
  return { key, traffic };
}
