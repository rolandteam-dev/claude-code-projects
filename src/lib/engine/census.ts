/**
 * Aggregate a buyer census. The result is counts only: no email, name, phone,
 * or address is copied onto it.
 */
import { evaluateBuyer, buyerTagRule, sellerTagName, type BuyerRule, type IneligibleReason } from "./eligibility";
import { normalizeEmail, type SuppressionList } from "./suppression";

export type CensusPerson = {
  email: string;
  tags: string[];
  stage: string;
  source: string;
};

export type CensusReport = {
  scanned: number;
  buyers: number;
  eligible: number;
  ineligible: Partial<Record<IneligibleReason, number>>;
  /** Eligible contacts only. */
  byStage: Record<string, number>;
  /** Eligible contacts only. */
  bySource: Record<string, number>;
};

const LABEL_CAP = 50;

function label(value: unknown): string {
  const text = typeof value === "string" ? value.trim().slice(0, 80) : "";
  if (!text || text.includes("@")) return "(none)";
  return text;
}

function bump(bag: Record<string, number>, key: string): void {
  const keys = Object.keys(bag);
  if (bag[key] !== undefined || keys.length < LABEL_CAP) {
    bag[key] = (bag[key] ?? 0) + 1;
    return;
  }
  bag["(other)"] = (bag["(other)"] ?? 0) + 1;
}

/** Keep only the fields the census is allowed to see. */
export function personFromFub(raw: unknown): CensusPerson {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  let email = "";
  if (Array.isArray(record.emails)) {
    for (const item of record.emails) {
      if (item && typeof item === "object" && typeof (item as { value?: unknown }).value === "string") {
        email = (item as { value: string }).value;
        break;
      }
    }
  }
  if (!email && typeof record.email === "string") email = record.email;
  const tags = Array.isArray(record.tags) ? record.tags.map((tag) => String(tag)) : [];
  let stage = "";
  if (typeof record.stage === "string") stage = record.stage;
  else if (record.stage && typeof record.stage === "object" && typeof (record.stage as { name?: unknown }).name === "string") {
    stage = (record.stage as { name: string }).name;
  }
  const source = typeof record.source === "string" ? record.source : "";
  return { email, tags, stage, source };
}

export function summarizeBuyerCensus(
  people: readonly CensusPerson[],
  ctx: {
    rule?: BuyerRule;
    sellerTag?: string;
    suppression: Pick<SuppressionList, "reason">;
    excluded: Set<string>;
    exclusionsUnavailable?: boolean;
    env?: NodeJS.ProcessEnv;
  },
): CensusReport {
  const rule = ctx.rule ?? buyerTagRule(ctx.env);
  const sellerTag = ctx.sellerTag ?? sellerTagName(ctx.env);
  const excluded = new Set([...ctx.excluded].map((email) => normalizeEmail(email)));
  const report: CensusReport = {
    scanned: 0,
    buyers: 0,
    eligible: 0,
    ineligible: {},
    byStage: {},
    bySource: {},
  };

  for (const person of people) {
    report.scanned += 1;
    const decision = evaluateBuyer(
      { email: person.email, tags: person.tags, stage: person.stage },
      {
        rule,
        sellerTag,
        suppression: ctx.suppression,
        excluded,
        exclusionsUnavailable: ctx.exclusionsUnavailable,
        env: ctx.env,
      },
    );
    if (!decision.eligible) {
      report.ineligible[decision.reason] = (report.ineligible[decision.reason] ?? 0) + 1;
      // Sellers and non-buyers are outside the buyer pool. A buyer who fails a
      // later check is still a buyer, just not eligible.
      if (decision.reason !== "not-buyer" && decision.reason !== "seller") report.buyers += 1;
      continue;
    }
    report.buyers += 1;
    report.eligible += 1;
    bump(report.byStage, label(person.stage));
    bump(report.bySource, label(person.source));
  }

  return report;
}
