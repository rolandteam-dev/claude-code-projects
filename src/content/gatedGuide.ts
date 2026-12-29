/**
 * The free "Behind the gate" buyer field guide offered from
 * guide.therolandteam.com/gated-communities (linked from the gated and golf
 * community videos).
 *
 * Same intake, FUB sourcing and email as the relocation and Summerlin guides;
 * only the offer, the tag and the copy differ. The PDF lives in Google Drive
 * (anyone with the link). To update the guide, replace the file in Drive in
 * place and the link keeps working.
 */
import type { RelocationGuide } from "@/content/relocationGuides";

export const gatedGuide: Pick<RelocationGuide, "title" | "tagline" | "cover"> & {
  slug: string;
  clickName: string;
  emailSubject: string;
  part: string;
  blurb: string;
  pdfUrl: string;
} = {
  slug: "gated",
  clickName: "Gated Communities",
  emailSubject: "Your gated communities guide",
  title: "Behind the gate.",
  tagline: "Seven gated communities in Las Vegas and Henderson, what the gate really does, and what you pay on top of the house.",
  blurb: "Seven gated communities, what each gate really is, the three layers of costs, and the questions to ask before you tour.",
  part: "Buyer field guide",
  cover: "dark",
  pdfUrl: "https://drive.google.com/uc?export=download&id=1AP9VoQYT3XbDiRneXteiAdqE2zkLY956",
};

/** The FUB tag every gated guide lead gets (plus the channel Source). */
export const GATED_TAG = "Gated Guide";

export const gatedChapters = [
  {
    n: "01",
    title: "What a gate actually is",
    body: "\"Guard-gated\" has no standard behind it. Three questions that work at any gate: is it staffed, is it stacked, is the club separate.",
  },
  {
    n: "02",
    title: "The Las Vegas side",
    body: "Queensridge, The Ridges, Red Rock Country Club and Reverence: what the gate is at each one and what to watch for.",
  },
  {
    n: "03",
    title: "The Henderson side",
    body: "Seven Hills, Tuscany and Anthem Country Club, plus a quick look at MacDonald Highlands, Ascaya and Lake Las Vegas.",
  },
  {
    n: "04",
    title: "What it really costs",
    body: "Three layers: the master association, the community or enclave HOA, and the club. With a box to fill in for the home you are looking at.",
  },
  {
    n: "05",
    title: "Gate or golf club?",
    body: "Which courses come with the house, which are a separate purchase, and which are still being built.",
  },
  {
    n: "06",
    title: "Before you tour",
    body: "The mistake that costs buyers real money, and the questions to ask at every gate, in writing.",
  },
];

export const gatedCosts = [
  { layer: "Layer 1", title: "Master association", body: "Applies in many master-planned areas. It covers shared parks, trails and common areas, and it is billed on top of everything else." },
  { layer: "Layer 2", title: "Community or enclave HOA", body: "Pays for the gate and the amenities. A gate inside the gate adds its own association, so you can owe two or three bills before you reach the club." },
  { layer: "Layer 3", title: "Club membership", body: "Usually its own purchase: an initiation fee up front, then monthly dues. It often does not come with the house and may not transfer when you sell." },
];
