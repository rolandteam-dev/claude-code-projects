/**
 * Every gated / YouTube guide email the click tracker can label.
 *
 * Labels are derived from each guide's own config (slug, click name, subject,
 * PDF URLs). A new guide is labeled correctly once it is added here from its
 * config — the Resend webhook does not guess from subject text.
 *
 * `guideCatalogGaps()` fails the self-test and the production build when a
 * landing page, PDF, or guide email exists without a matching catalog entry.
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { boulderGuide } from "@/content/boulderCityGuide";
import { burnedGuide } from "@/content/burnedGuide";
import { gatedGuide } from "@/content/gatedGuide";
import { investorGuide } from "@/content/investorGuide";
import { newConstructionGuide } from "@/content/newConstructionGuide";
import { combinedGuidePdfUrl, relocationGuides } from "@/content/relocationGuides";
import { sellerPrepGuide } from "@/content/sellerPrepGuide";
import { summerlinGuide } from "@/content/summerlinGuide";
import { vegasVsPhoenixGuide } from "@/content/vegasVsPhoenixGuide";

export type GuideOffer = {
  slug: string;
  name: string;
  emailSubject: string;
  landingPath: string;
  sendFn: string;
  pdfUrls: string[];
  readUrls: string[];
};

type TopicGuide = {
  slug: string;
  clickName: string;
  emailSubject: string;
  pdfUrl: string;
};

function topicOffer(
  guide: TopicGuide,
  landingPath: string,
  sendFn: string,
): GuideOffer {
  return {
    slug: guide.slug,
    name: guide.clickName,
    emailSubject: guide.emailSubject,
    landingPath,
    sendFn,
    pdfUrls: [guide.pdfUrl],
    readUrls: [],
  };
}

export const relocationGuideOffer: GuideOffer = {
  slug: "relocation",
  name: "Las Vegas Relocation",
  emailSubject: "Your Las Vegas guides",
  landingPath: "/guide",
  sendFn: "sendGuideEmail",
  pdfUrls: [...relocationGuides.map((guide) => guide.pdfUrl), combinedGuidePdfUrl],
  readUrls: relocationGuides.map((guide) => guide.readUrl),
};

/** Topic guides in the same order the intake route checks `guide=`. */
const TOPIC_GUIDES: Array<{ guide: TopicGuide; landingPath: string; sendFn: string }> = [
  { guide: summerlinGuide, landingPath: "/summerlin", sendFn: "sendSummerlinEmail" },
  { guide: gatedGuide, landingPath: "/gated-communities", sendFn: "sendGatedEmail" },
  { guide: investorGuide, landingPath: "/investing", sendFn: "sendInvestorEmail" },
  { guide: boulderGuide, landingPath: "/boulder-city", sendFn: "sendBoulderEmail" },
  { guide: newConstructionGuide, landingPath: "/new-build", sendFn: "sendNewConstructionEmail" },
  { guide: burnedGuide, landingPath: "/dont-get-burned", sendFn: "sendBurnedEmail" },
  { guide: vegasVsPhoenixGuide, landingPath: "/vegas-vs-phoenix", sendFn: "sendVegasVsPhoenixEmail" },
  { guide: sellerPrepGuide, landingPath: "/before-you-list", sendFn: "sendSellerPrepEmail" },
];

export const guideOffers: GuideOffer[] = [
  relocationGuideOffer,
  ...TOPIC_GUIDES.map(({ guide, landingPath, sendFn }) => topicOffer(guide, landingPath, sendFn)),
];

export function guideOfferBySlug(slug: string): GuideOffer | undefined {
  return guideOffers.find((offer) => offer.slug === slug);
}

export function guideEmailKind(slug: string): string {
  return `guide-${slug}`;
}

function pdfUrlsIn(src: string): string[] {
  const urls = [...src.matchAll(/pdfUrl:\s*"([^"]+)"/g)].map((match) => match[1]);
  const combined = src.match(/combinedGuidePdfUrl\s*=\s*\n?\s*"([^"]+)"/);
  if (combined) urls.push(combined[1]);
  return urls;
}

/**
 * Gaps that would let a guide ship without a Follow Up Boss click label.
 * Empty means every landing page, PDF, and guide email is in the catalog.
 */
export function guideCatalogGaps(root = process.cwd()): string[] {
  const gaps: string[] = [];
  const paths = new Set(guideOffers.map((offer) => offer.landingPath));
  const pdfs = new Set(guideOffers.flatMap((offer) => offer.pdfUrls));
  const sendFns = new Set(guideOffers.map((offer) => offer.sendFn));

  const guideApp = join(root, "src/app/(guide)");
  if (existsSync(guideApp)) {
    for (const entry of readdirSync(guideApp, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!existsSync(join(guideApp, entry.name, "page.tsx"))) continue;
      const landingPath = `/${entry.name}`;
      if (!paths.has(landingPath)) {
        gaps.push(`landing page ${landingPath} is missing from src/content/guideOffers.ts`);
      }
    }
  }

  for (const offer of guideOffers) {
    const dir = offer.landingPath.replace(/^\//, "");
    if (!existsSync(join(guideApp, dir, "page.tsx"))) {
      gaps.push(`catalog entry ${offer.slug} has no landing page at src/app/(guide)/${dir}/page.tsx`);
    }
  }

  const contentDir = join(root, "src/content");
  if (existsSync(contentDir)) {
    for (const file of readdirSync(contentDir)) {
      if (file !== "relocationGuides.ts" && !file.endsWith("Guide.ts")) continue;
      const src = readFileSync(join(contentDir, file), "utf8");
      for (const url of pdfUrlsIn(src)) {
        if (!pdfs.has(url)) gaps.push(`PDF ${url} in src/content/${file} is missing from src/content/guideOffers.ts`);
      }
    }
  }

  const publicGuides = join(root, "public/guides");
  if (existsSync(publicGuides)) {
    for (const file of readdirSync(publicGuides)) {
      if (!file.toLowerCase().endsWith(".pdf")) continue;
      const url = `/guides/${file}`;
      if (![...pdfs].some((pdf) => pdf === url || pdf.endsWith(url))) {
        gaps.push(`PDF public/guides/${file} is missing from src/content/guideOffers.ts`);
      }
    }
  }

  const emailPath = join(root, "src/lib/guides/email.ts");
  if (existsSync(emailPath)) {
    const emailSrc = readFileSync(emailPath, "utf8");
    for (const match of emailSrc.matchAll(/export async function (send\w+Email)/g)) {
      if (!sendFns.has(match[1])) {
        gaps.push(`guide email ${match[1]} is missing from src/content/guideOffers.ts`);
      }
    }
    for (const offer of guideOffers) {
      if (!emailSrc.includes(`function ${offer.sendFn}`)) {
        gaps.push(`catalog entry ${offer.slug} has no email sender ${offer.sendFn}`);
      }
    }
  }

  const middlewarePath = join(root, "src/middleware.ts");
  if (existsSync(middlewarePath)) {
    const middleware = readFileSync(middlewarePath, "utf8");
    for (const offer of guideOffers) {
      if (!middleware.includes(`"${offer.landingPath}"`)) {
        gaps.push(`catalog entry ${offer.slug} landing path ${offer.landingPath} is missing from src/middleware.ts`);
      }
    }
  }

  return gaps;
}
