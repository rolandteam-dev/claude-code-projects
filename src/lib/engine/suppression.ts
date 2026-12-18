/**
 * Suppression and exclusion for a cold send.
 *
 * Bounces, complaints, and unsubscribes are recorded here (and also honored
 * when Follow Up Boss already carries the matching tag). A separate exclusion
 * set is people already on AgentLoft alerts or Ylopo: matched by email, loaded
 * from RUUSTER_EXCLUSION_EMAILS or RUUSTER_EXCLUSION_FILE. The file is never
 * committed.
 */
import { readFileSync } from "fs";

export type SuppressReason = "bounce" | "complaint" | "unsubscribe";

const RANK: Record<SuppressReason, number> = { unsubscribe: 1, bounce: 2, complaint: 3 };

/** The tag Follow Up Boss uses when someone is already on AgentLoft alerts. */
export const AGENTLOFT_ALERTS_TAG = "AgentLoft Alerts";

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export class SuppressionList {
  private readonly reasons = new Map<string, SuppressReason>();

  add(email: string, reason: SuppressReason): void {
    const key = normalizeEmail(email);
    if (!key.includes("@")) return;
    const prev = this.reasons.get(key);
    if (!prev || RANK[reason] > RANK[prev]) this.reasons.set(key, reason);
  }

  reason(email: string): SuppressReason | null {
    return this.reasons.get(normalizeEmail(email)) ?? null;
  }

  get size(): number {
    return this.reasons.size;
  }
}

/**
 * Tags that mean "never email this contact." Same default as the homeowner
 * seller path. FUB_SUPPRESS_TAGS overrides it.
 */
export function fubSuppressTags(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = (env.FUB_SUPPRESS_TAGS || "Bounced, Unsubscribed, Complained, Do Not Email").trim();
  return raw
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

export function hasTag(tags: readonly string[], want: string): boolean {
  const needle = want.trim().toLowerCase();
  if (!needle) return false;
  return tags.some((tag) => tag.trim().toLowerCase() === needle);
}

/** Map a matching Follow Up Boss suppression tag onto a reason, if any. */
export function fubTagSuppressReason(tags: readonly string[], env: NodeJS.ProcessEnv = process.env): SuppressReason | "fub-suppressed" | null {
  const hit = fubSuppressTags(env).find((tag) => hasTag(tags, tag));
  if (!hit) return null;
  const name = hit.toLowerCase();
  if (name === "bounced") return "bounce";
  if (name === "complained") return "complaint";
  if (name === "unsubscribed" || name === "do not email") return "unsubscribe";
  return "fub-suppressed";
}

export function hasAgentLoftAlertsTag(tags: readonly string[]): boolean {
  return hasTag(tags, AGENTLOFT_ALERTS_TAG);
}

/** Pull email addresses out of a comma- or line-separated list. Comments (#) are skipped. */
export function parseExclusionText(text: string): Set<string> {
  const out = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.split("#")[0] ?? "";
    for (const part of line.split(",")) {
      const item = normalizeEmail(part);
      if (!item || item.includes(" ") || !item.includes("@")) continue;
      if ((item.match(/@/g) ?? []).length !== 1) continue;
      out.add(item);
    }
  }
  return out;
}

export type ExclusionLoad = {
  /** A list source was set and could be read. An empty file still counts. */
  configured: boolean;
  /** At least one address was loaded. The send gate requires this. */
  populated: boolean;
  emails: Set<string>;
  error: string | null;
};

/**
 * Load the AgentLoft / Ylopo exclusion list. A missing file, or no source at
 * all, is not configured — callers must fail closed rather than mail everyone.
 */
export function loadExclusions(
  opts: { env?: NodeJS.ProcessEnv; readFile?: (path: string) => string } = {},
): ExclusionLoad {
  const env = opts.env ?? process.env;
  const readFile = opts.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const filePath = (env.RUUSTER_EXCLUSION_FILE ?? "").trim();
  const inline = env.RUUSTER_EXCLUSION_EMAILS;
  if (!filePath && (inline === undefined || inline.trim() === "")) {
    return { configured: false, populated: false, emails: new Set(), error: null };
  }

  const emails = new Set<string>();
  if (inline !== undefined && inline.trim() !== "") {
    for (const item of parseExclusionText(inline)) emails.add(item);
  }
  if (filePath) {
    try {
      for (const item of parseExclusionText(readFile(filePath))) emails.add(item);
    } catch {
      return {
        configured: false,
        populated: false,
        emails: new Set(),
        error: "exclusion file could not be read",
      };
    }
  }
  return { configured: true, populated: emails.size > 0, emails, error: null };
}
