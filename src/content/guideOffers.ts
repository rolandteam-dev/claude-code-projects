/**
 * Every gated / YouTube guide email the click tracker can label.
 *
 * Labels are derived from each guide's own config (slug, click name, subject,
 * PDF URLs). A new guide is labeled correctly once it is added here from its
 * config — the Resend webhook does not guess from subject text.
 */
import { boulderGuide } from "@/content/boulderCityGuide";
import { burnedGuide } from "@/content/burnedGuide";
import { gatedGuide } from "@/content/gatedGuide";
import { investorGuide } from "@/content/investorGuide";
import { newConstructionGuide } from "@/content/newConstructionGuide";
import { combinedGuidePdfUrl, relocationGuides } from "@/content/relocationGuides";
import { summerlinGuide } from "@/content/summerlinGuide";
import { vegasVsPhoenixGuide } from "@/content/vegasVsPhoenixGuide";

export type GuideOffer = {
  slug: string;
  name: string;
  emailSubject: string;
  pdfUrls: string[];
  readUrls: string[];
};

type TopicGuide = {
  slug: string;
  clickName: string;
  emailSubject: string;
  pdfUrl: string;
};

function topicOffer(guide: TopicGuide): GuideOffer {
  return {
    slug: guide.slug,
    name: guide.clickName,
    emailSubject: guide.emailSubject,
    pdfUrls: [guide.pdfUrl],
    readUrls: [],
  };
}

export const relocationGuideOffer: GuideOffer = {
  slug: "relocation",
  name: "Las Vegas Relocation",
  emailSubject: "Your Las Vegas guides",
  pdfUrls: [...relocationGuides.map((guide) => guide.pdfUrl), combinedGuidePdfUrl],
  readUrls: relocationGuides.map((guide) => guide.readUrl),
};

/** Topic guides in the same order the intake route checks `guide=`. */
const TOPIC_GUIDES: TopicGuide[] = [
  summerlinGuide,
  gatedGuide,
  investorGuide,
  boulderGuide,
  newConstructionGuide,
  burnedGuide,
  vegasVsPhoenixGuide,
];

export const guideOffers: GuideOffer[] = [relocationGuideOffer, ...TOPIC_GUIDES.map(topicOffer)];

export function guideOfferBySlug(slug: string): GuideOffer | undefined {
  return guideOffers.find((offer) => offer.slug === slug);
}

export function guideEmailKind(slug: string): string {
  return `guide-${slug}`;
}
