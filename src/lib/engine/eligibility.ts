/**
 * Who may receive a Ruuster wake-up. Sellers stay with the Homeowner Engine.
 * Everyone else still has to clear email shape, suppression, the AgentLoft
 * tag, and the AgentLoft/Ylopo exclusion list.
 */
import { backlogEmailBlockReason } from "@/lib/homeowners/sellerBacklog";
import {
  fubTagSuppressReason,
  hasAgentLoftAlertsTag,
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
  | "exclusions-unavailable";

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
  person: { email?: string; tags?: readonly string[] },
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

  if (hasAgentLoftAlertsTag(tags)) return { eligible: false, reason: "agentloft-alerts" };

  if (ctx.excluded.has(email.trim().toLowerCase())) return { eligible: false, reason: "excluded" };

  return { eligible: true };
}
