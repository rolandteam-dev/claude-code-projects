/**
 * What the Segment Watch email says about Referral Watch.
 *
 * Ingested findings are always included. The listing-side MLS name match is
 * off unless REFERRAL_WATCH_AUTO_ENABLED is exactly "true", because it
 * replaces the ungated name count with a departure-date gate.
 */
import type { IngestedEmailRow } from "./email";
import {
  alertsForEmail,
  buildDatedMatcher,
  countOpen,
  legacyListAgentCount,
  listingSideMlsMatches,
  suppressionSet,
  type ClosingSideInput,
  type DatedFormer,
  type MlsListingMatch,
  type StoredAlert,
} from "./model";

export function autoReferralEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.REFERRAL_WATCH_AUTO_ENABLED === "true";
}

export type ReferralReport = {
  autoEnabled: boolean;
  cardCount: number;
  openCount: number;
  ingested: IngestedEmailRow[];
  mlsListing: MlsListingMatch[];
  emailedKeys: string[];
};

type NameRow = { mlsNumber?: string; address?: string; listAgent?: string };

export function buildReferralReport(input: {
  autoEnabled: boolean;
  alerts: StoredAlert[];
  propertyRefs: Array<{ mlsId?: string; address?: string }>;
  solds: ClosingSideInput[];
  listings: NameRow[];
  matchName: (agentName: string) => string | null;
  roster: Array<{ name: string; departedAt: string | null }>;
}): ReferralReport {
  const fresh = alertsForEmail(input.alerts);
  const ingested: IngestedEmailRow[] = fresh.map((row) => ({
    agentName: row.agentName,
    address: row.address,
    city: row.city,
    zip: row.zip,
    closeDate: row.closeDate,
    clientName: row.clientName,
    fubPersonId: row.fubPersonId,
    fubName: row.fubName,
    fubSource: row.fubSource,
    confidence: row.confidence,
    side: row.side,
  }));
  const suppressed = suppressionSet(input.propertyRefs.length ? input.propertyRefs : input.alerts);
  const dated: (name: string) => DatedFormer | null = buildDatedMatcher(input.roster);
  const mlsListing = input.autoEnabled
    ? listingSideMlsMatches(input.solds, dated, suppressed)
    : [];
  const legacy = input.autoEnabled
    ? 0
    : legacyListAgentCount(input.solds, input.matchName, suppressed) +
      legacyListAgentCount(input.listings, input.matchName, suppressed);
  return {
    autoEnabled: input.autoEnabled,
    cardCount: ingested.length + (input.autoEnabled ? mlsListing.length : legacy),
    openCount: countOpen(input.alerts),
    ingested,
    mlsListing,
    emailedKeys: fresh.map((row) => row.dedupeKey),
  };
}
