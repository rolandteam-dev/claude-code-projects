/**
 * Who may receive a Ruuster wake-up. Sellers stay with the Homeowner Engine.
 * Everyone else still has to clear email shape, suppression, the AgentLoft
 * tags, excluded pipeline stages, and the AgentLoft/Ylopo exclusion list.
 */
import { backlogEmailBlockReason } from "@/lib/homeowners/sellerBacklog";
import {
  fubTagSuppressReason,
  hasExclusionTag,
  hasTag,
  type SuppressionList,
} from "./suppression";

export type BuyerRule = { mode: "tags" | "all-non-seller"; tags: string[] };

export type IneligibleReason =
  | "not-buyer"
  | "seller"
  | "invalid-email"
  | "bounce"
  | "complaint"
  | "unsubscribe"
  | "fub-suppressed"
  | "agentloft-alerts"
  | "excluded"
  | "excluded-stage"
  | "exclusions-unavailable";

/**
 * Active deals, closed clients, and non-buyer pipeline stages. A cold
 * wake-up must not land on these contacts. Match is case-insensitive.
 */
export const DEFAULT_EXCLUDED_STAGES = [
  "Closed",
  "Under Contract",
  "Submitting Offers",
  "Showing Homes",
  "Appointment Set",
  "Met with Customer",
  "Sphere",
  "Recruiting",
  "Referred Out",
  "Vendor",
  "Listing Agreement",
] as const;

/** Comma-separated override. Unset or blank keeps the safe default list. */
export function excludedStages(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = (env.RUUSTER_EXCLUDED_STAGES ?? "").trim();
  if (!raw) return [...DEFAULT_EXCLUDED_STAGES];
  const stages = raw
    .split(",")
    .map((stage) => stage.trim())
    .filter(Boolean);
  return stages.length ? stages : [...DEFAULT_EXCLUDED_STAGES];
}

export function isExcludedStage(stage: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const name = (stage ?? "").trim().toLowerCase();
  if (!name) return false;
  return excludedStages(env).some((item) => item.trim().toLowerCase() === name);
}

export type BuyerDecision = { eligible: true } | { eligible: false; reason: IneligibleReason };

/** Same default as sellerTag() in the homeowner seller path. */
export function sellerTagName(env: NodeJS.ProcessEnv = process.env): string {
  return (env.SELLER_AUTO_TAG || "Seller").trim() || "Seller";
}

/**
 * Which contacts count as buyers. Default tags are "Buyer" and "Buyer Lead".
 * RUUSTER_BUYER_TAGS=* counts every contact who is not tagged as a seller.
 */
export function buyerTagRule(env: NodeJS.ProcessEnv = process.env): BuyerRule {
  const raw = (env.RUUSTER_BUYER_TAGS ?? "Buyer,Buyer Lead").trim();
  if (raw === "*") return { mode: "all-non-seller", tags: [] };
  const tags = raw
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
  return { mode: "tags", tags: tags.length ? tags : ["Buyer", "Buyer Lead"] };
}

export function isBuyerContact(tags: readonly string[], rule: BuyerRule, sellerTag: string): boolean {
  if (hasTag(tags, sellerTag)) return false;
  if (rule.mode === "all-non-seller") return true;
  return rule.tags.some((tag) => hasTag(tags, tag));
}

export function evaluateBuyer(
  person: { email?: string; tags?: readonly string[]; stage?: string },
  ctx: {
    rule: BuyerRule;
    sellerTag: string;
    suppression: Pick<SuppressionList, "reason">;
    excluded: Set<string>;
    exclusionsUnavailable?: boolean;
    env?: NodeJS.ProcessEnv;
  },
): BuyerDecision {
  const tags = person.tags ?? [];
  if (!isBuyerContact(tags, ctx.rule, ctx.sellerTag)) {
    return { eligible: false, reason: hasTag(tags, ctx.sellerTag) ? "seller" : "not-buyer" };
  }
  if (ctx.exclusionsUnavailable) return { eligible: false, reason: "exclusions-unavailable" };

  const email = (person.email ?? "").trim();
  if (backlogEmailBlockReason(email)) return { eligible: false, reason: "invalid-email" };

  const local = ctx.suppression.reason(email);
  if (local) return { eligible: false, reason: local };

  const fromFub = fubTagSuppressReason(tags, ctx.env);
  if (fromFub) return { eligible: false, reason: fromFub };

  if (hasExclusionTag(tags, ctx.env)) return { eligible: false, reason: "agentloft-alerts" };

  if (ctx.excluded.has(email.trim().toLowerCase())) return { eligible: false, reason: "excluded" };

  if (isExcludedStage(person.stage, ctx.env)) return { eligible: false, reason: "excluded-stage" };

  return { eligible: true };
}
