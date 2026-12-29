/**
 * The free "Rent it right" investor field guide offered from
 * guide.therolandteam.com/investing (linked from the rental, short-term rental
 * and PadSplit investor videos).
 *
 * Same intake, FUB sourcing and email as the relocation, Summerlin and gated
 * guides; only the offer, the tag and the copy differ. The PDF lives in Google
 * Drive (anyone with the link). To update the guide, replace the file in Drive
 * in place and the link keeps working.
 */
import type { RelocationGuide } from "@/content/relocationGuides";

export const investorGuide: Pick<RelocationGuide, "title" | "tagline" | "cover"> & {
  slug: string;
  clickName: string;
  emailSubject: string;
  part: string;
  blurb: string;
  pdfUrl: string;
} = {
  slug: "investor",
  clickName: "Investor",
  emailSubject: "Your investor guide",
  title: "Rent it right.",
  tagline: "Four ways to rent a Las Vegas house, what each one really takes, and the checks to run before you write an offer.",
  blurb: "Four ways to rent a Las Vegas house, the rules to check first, and a worksheet to run any house four ways.",
  part: "Investor field guide",
  cover: "light",
  pdfUrl: "https://drive.google.com/uc?export=download&id=1Ii4twrDcaZh4a9MxeWogZnhVUVpiqygz",
};

/** The FUB tag every investor guide lead gets (plus the channel Source). */
export const INVESTOR_TAG = "Investor Guide";

export const investorChapters = [
  {
    n: "01",
    title: "Pick the strategy first",
    body: "The same address can lose money one way and make money another, and the rules decide which ways are even open to you.",
  },
  {
    n: "02",
    title: "The regular long term rental",
    body: "The six costs people leave out, who it fits, and why it is a bet on the future, not a paycheck today.",
  },
  {
    n: "03",
    title: "Furnished, 31 days and up",
    body: "The middle option almost nobody explains, and the one number that decides which rules apply.",
  },
  {
    n: "04",
    title: "Airbnb under the new rules",
    body: "What changed, the four catches, and who it is good news for.",
  },
  {
    n: "05",
    title: "PadSplit, rent by the room",
    body: "How it works, what the right house looks like, and the risks, plainly. Including who should skip it.",
  },
  {
    n: "06",
    title: "Run it four ways",
    body: "A worksheet to fill in for any house, and the checklist to run before you write the offer.",
  },
];

export const investorOptions = [
  { layer: "Option one", title: "Regular long term rental", body: "Simple and hands off, but it often costs more to own than it rents for. A bet on the future." },
  { layer: "Option two", title: "Furnished, 31 days and up", body: "Earns more than an unfurnished lease and sits outside the short-term rental rules, if you get one number right." },
  { layer: "Option three", title: "Airbnb, under the new rules", body: "More open than it was, but a license you may not get, spacing rules, and a court case that can still move." },
  { layer: "Option four", title: "PadSplit, by the room", body: "A bigger house, no HOA, and a business you run. It hinges on zoning, occupancy and your HOA." },
];
