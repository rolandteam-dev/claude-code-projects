/**
 * Referral Watch findings: the dedupe key, status rules, audit-CSV filter,
 * and the listing-side MLS name match (date-gated, suppressed when an
 * ingested finding already covers the property).
 *
 * Confidence is whatever the sender supplies. This module does not decide
 * whether a deal is a company lead.
 */

export const ALERT_STATUSES = ["open", "paid", "dismissed"] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];

export type AlertInput = {
  agentName: string;
  address: string;
  city: string;
  zip: string;
  mlsId: string;
  side: string;
  closeDate: string;
  clientName: string;
  fubPersonId: string;
  fubName: string;
  fubSource: string;
  confidence: string;
  evidence: string;
  notes: string;
  status: AlertStatus;
};

export type StoredAlert = AlertInput & {
  dedupeKey: string;
  emailedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export class AlertInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AlertInputError";
  }
}

/** Street line used in the dedupe key and in property matching. */
export function normalizeAddress(raw: string): string {
  return (raw || "")
    .toLowerCase()
    .replace(/[#.,]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Accepts YYYY-MM-DD and M/D/YYYY. Anything else is "". */
export function normalizeCloseDate(raw: string): string {
  const s = (raw || "").trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (!us) return "";
  let year = Number(us[3]);
  if (year < 100) year += 2000;
  const month = String(us[1]).padStart(2, "0");
  const day = String(us[2]).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function normalizeSide(raw: string): "buy" | "list" | "both" | "" {
  const s = (raw || "").trim().toLowerCase();
  if (!s) return "";
  const buy = /\bbuy/.test(s);
  const list = /\blist/.test(s);
  if (buy && list) return "both";
  if (buy) return "buy";
  if (list) return "list";
  return "";
}

export function normalizeStatus(raw: string | undefined | null): AlertStatus {
  const s = (raw || "").trim().toLowerCase();
  if (!s || s === "open") return "open";
  if (s === "paid" || s === "resolved") return "paid";
  if (s === "dismissed" || s === "dismiss") return "dismissed";
  throw new AlertInputError(`status must be open, paid, or dismissed (got ${JSON.stringify(raw)})`);
}

/**
 * MLS id when we have one, otherwise the normalized street plus close date.
 * Senders should keep sending the same mls id; a later post without it will
 * not find the mls-keyed row.
 */
export function alertDedupeKey(input: { mlsId?: string; address?: string; closeDate?: string }): string {
  const mls = (input.mlsId || "").trim();
  if (mls) return `mls:${mls}`;
  const address = normalizeAddress(input.address || "");
  const closeDate = normalizeCloseDate(input.closeDate || "");
  if (!address || !closeDate) {
    throw new AlertInputError("mlsId is required, or both address and closeDate");
  }
  return `addr:${address}|${closeDate}`;
}

const clip = (value: unknown, max: number): string => String(value ?? "").trim().slice(0, max);

function field(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = obj[key];
    if (value == null) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return "";
}

/** One JSON object (camelCase, with snake_case aliases) → a validated input. */
export function parseAlertInput(raw: unknown): AlertInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AlertInputError("each alert must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const agentName = clip(field(obj, "agentName", "agent_name", "agent"), 200);
  if (!agentName) throw new AlertInputError("agentName is required");
  const mlsId = clip(field(obj, "mlsId", "mls_id", "mls"), 40);
  const address = clip(field(obj, "address", "propertyAddress", "property_address"), 300);
  const closeDate = normalizeCloseDate(field(obj, "closeDate", "close_date", "soldDate", "sold_date"));
  // Throws when the row cannot be keyed.
  alertDedupeKey({ mlsId, address, closeDate });
  const status = normalizeStatus(
    field(obj, "status", "payout_status", "payoutStatus") || undefined,
  );
  return {
    agentName,
    address,
    city: clip(field(obj, "city"), 80),
    zip: clip(field(obj, "zip", "postalCode", "postal_code"), 10),
    mlsId,
    side: normalizeSide(field(obj, "side")),
    closeDate,
    clientName: clip(field(obj, "clientName", "client_name", "buyerOnTitle", "buyer_on_title"), 300),
    fubPersonId: clip(field(obj, "fubPersonId", "fub_person_id", "fubId", "fub_id"), 40),
    fubName: clip(field(obj, "fubName", "fub_name"), 200),
    fubSource: clip(field(obj, "fubSource", "fub_source", "leadSource", "lead_source"), 200),
    confidence: clip(field(obj, "confidence"), 80),
    evidence: clip(field(obj, "evidence", "evidenceSummary", "evidence_summary"), 8000),
    notes: clip(field(obj, "notes"), 8000),
    status,
  };
}

export function parseAlertBody(body: unknown): AlertInput[] {
  if (Array.isArray(body)) {
    if (body.length === 0) throw new AlertInputError("alert array is empty");
    if (body.length > 100) throw new AlertInputError("at most 100 alerts per request");
    return body.map(parseAlertInput);
  }
  if (body && typeof body === "object" && Array.isArray((body as { alerts?: unknown }).alerts)) {
    return parseAlertBody((body as { alerts: unknown[] }).alerts);
  }
  return [parseAlertInput(body)];
}

const TERMINAL: ReadonlySet<AlertStatus> = new Set(["paid", "dismissed"]);

/**
 * A paid or dismissed row stays that way. A later post can move open → paid
 * or dismissed, and can move between paid and dismissed, but cannot reopen.
 */
export function mergeStatus(existing: AlertStatus | null, incoming: AlertStatus): AlertStatus {
  if (existing && TERMINAL.has(existing) && incoming === "open") return existing;
  return incoming;
}

export function applyUpsert(existing: StoredAlert | null, input: AlertInput, now: string): StoredAlert {
  const dedupeKey = alertDedupeKey(input);
  const status = mergeStatus(existing?.status ?? null, input.status);
  return {
    ...input,
    status,
    dedupeKey,
    emailedAt: existing?.emailedAt ?? null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

export function alertsForEmail(rows: StoredAlert[]): StoredAlert[] {
  return rows.filter((row) => row.status === "open" && !row.emailedAt);
}

export function countOpen(rows: StoredAlert[]): number {
  return rows.filter((row) => row.status === "open").length;
}

/** Property identities an ingested row should suppress an MLS name match for. */
export function propertyTokens(input: { mlsId?: string; address?: string }): string[] {
  const tokens: string[] = [];
  const mls = (input.mlsId || "").trim().toLowerCase();
  if (mls) tokens.push(`mls:${mls}`);
  const address = normalizeAddress(input.address || "");
  if (address) tokens.push(`addr:${address}`);
  return tokens;
}

export function suppressionSet(rows: Array<{ mlsId?: string; address?: string }>): Set<string> {
  const set = new Set<string>();
  for (const row of rows) {
    for (const token of propertyTokens(row)) set.add(token);
  }
  return set;
}

export function isSuppressed(
  input: { mlsId?: string; address?: string },
  suppressed: Set<string>,
): boolean {
  return propertyTokens(input).some((token) => suppressed.has(token));
}

// ---------------------------------------------------------------- audit seed

/** Street fragments imported as paid so they never alert. */
export const PAID_ADDRESS_NEEDLES = ["128 pollentia", "6117 musas garden", "4121 story rock"] as const;

export function isPaidSeedAddress(address: string): boolean {
  const normalized = normalizeAddress(address);
  return PAID_ADDRESS_NEEDLES.some((needle) => normalized.includes(needle));
}

export type AuditDecision =
  | { action: "skip"; reason: "paid-address" | "not-strong-review" }
  | { action: "upsert"; status: "open" | "paid" };

/**
 * Import rule for the production audit CSV:
 *   - the three named streets → paid (even though they are not review-flagged)
 *   - confidence starting with STRONG and review_flag Review → open
 *   - everything else → skip
 * Paid is checked first so a review-flagged row at one of those streets
 * would still be stored as paid.
 */
export function classifyAuditRow(row: {
  address?: string;
  confidence?: string;
  reviewFlag?: string;
}): AuditDecision {
  if (isPaidSeedAddress(row.address || "")) return { action: "upsert", status: "paid" };
  const confidence = (row.confidence || "").trim().toUpperCase();
  const review = (row.reviewFlag || "").trim().toLowerCase();
  if (confidence.startsWith("STRONG") && review === "review") return { action: "upsert", status: "open" };
  return { action: "skip", reason: "not-strong-review" };
}

// ---------------------------------------------------------------- departure gate + listing-side MLS

export type DatedFormer = { display: string; departedAt: string | null };

function nameTokens(value: string): string[] {
  return (value || "")
    .toLowerCase()
    .replace(/[.,]/g, "")
    .replace(/\b(jr|sr|ii|iii|iv)\b/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

function earlierDate(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a < b ? a : b;
}

/**
 * First + last name → display name and the earliest known departure date.
 * A person with no date is still returned; the date gate then declines them.
 */
export function buildDatedMatcher(
  people: Array<{ name: string; departedAt: string | null }>,
): (agentName: string) => DatedFormer | null {
  const byKey = new Map<string, DatedFormer>();
  for (const person of people) {
    const tokens = nameTokens(person.name);
    if (tokens.length < 2) continue;
    const key = `${tokens[0]} ${tokens[tokens.length - 1]}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, { display: person.name.trim(), departedAt: person.departedAt });
      continue;
    }
    prev.departedAt = earlierDate(prev.departedAt, person.departedAt);
  }
  return (agentName: string): DatedFormer | null => {
    if (!agentName) return null;
    for (const part of agentName.split(/[,/]|\band\b/i)) {
      const tokens = nameTokens(part);
      if (tokens.length < 2) continue;
      const hit = byKey.get(`${tokens[0]} ${tokens[tokens.length - 1]}`);
      if (hit) return hit;
    }
    return null;
  };
}

/**
 * True when the close date or the contract date is strictly after departure.
 * Same-day does not count. Missing departure, or no usable date, does not flag.
 */
export function dealIsAfterDeparture(input: {
  departedAt: string | null;
  closeDate?: string;
  contractDate?: string;
}): boolean {
  const departed = normalizeCloseDate(input.departedAt || "");
  if (!departed) return false;
  const dates = [input.closeDate, input.contractDate]
    .map((value) => normalizeCloseDate(value || ""))
    .filter(Boolean);
  return dates.some((date) => date > departed);
}

export type ClosingSideInput = {
  mlsNumber: string;
  address: string;
  city: string;
  zip: string;
  closeDate: string;
  contractDate?: string;
  listAgent: string;
  buyerAgent?: string;
};

export type MlsListingMatch = {
  agentName: string;
  address: string;
  city: string;
  zip: string;
  closeDate: string;
  mlsId: string;
  label: "MLS name match";
};

/**
 * Listing-side only. A former agent who appears only as the buyer agent is
 * ignored. Suppressed when any ingested finding (any status) covers the
 * same MLS id or normalized street.
 */
export function listingSideMlsMatches(
  closings: ClosingSideInput[],
  match: (agentName: string) => DatedFormer | null,
  suppressed: Set<string>,
): MlsListingMatch[] {
  const out: MlsListingMatch[] = [];
  for (const closing of closings) {
    const hit = match(closing.listAgent);
    if (!hit) continue;
    if (
      !dealIsAfterDeparture({
        departedAt: hit.departedAt,
        closeDate: closing.closeDate,
        contractDate: closing.contractDate,
      })
    ) {
      continue;
    }
    if (isSuppressed({ mlsId: closing.mlsNumber, address: closing.address }, suppressed)) continue;
    out.push({
      agentName: hit.display,
      address: closing.address,
      city: closing.city,
      zip: closing.zip,
      closeDate: normalizeCloseDate(closing.closeDate) || closing.closeDate,
      mlsId: closing.mlsNumber,
      label: "MLS name match",
    });
  }
  return out;
}

export type LegacyNameMatch = {
  agentName: string;
  address: string;
  city: string;
  zip: string;
  closeDate: string;
  mlsId: string;
};

/**
 * Ungated list-agent name hits, minus properties that already have a finding.
 * These rows are what the Referral watch card counts when the auto flag is off,
 * so the email can list the same deals the number includes.
 */
export function legacyListAgentMatches(
  rows: Array<{
    mlsNumber?: string;
    address?: string;
    city?: string;
    zip?: string;
    closeDate?: string;
    listAgent?: string;
  }>,
  matchName: (agentName: string) => string | null,
  suppressed: Set<string>,
): LegacyNameMatch[] {
  const out: LegacyNameMatch[] = [];
  for (const row of rows) {
    const agentName = matchName(row.listAgent || "");
    if (!agentName) continue;
    if (isSuppressed({ mlsId: row.mlsNumber, address: row.address }, suppressed)) continue;
    out.push({
      agentName,
      address: row.address || "",
      city: row.city || "",
      zip: row.zip || "",
      closeDate: row.closeDate || "",
      mlsId: row.mlsNumber || "",
    });
  }
  return out;
}

/** Ungated list-agent name hits, minus properties that already have a finding. */
export function legacyListAgentCount(
  rows: Array<{ mlsNumber?: string; address?: string; listAgent?: string }>,
  matchName: (agentName: string) => string | null,
  suppressed: Set<string>,
): number {
  return legacyListAgentMatches(rows, matchName, suppressed).length;
}
