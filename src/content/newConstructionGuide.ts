/**
 * The free "New Construction vs Resale Guide" buyer field guide offered from
 * guide.therolandteam.com/new-build (linked from the new construction video).
 *
 * Same intake, FUB sourcing and email as the other guides; only the offer, the tag
 * and the copy differ. The PDF lives in Google Drive (anyone with the link). To update
 * the guide, replace the file in Drive in place and the link keeps working.
 */
import type { RelocationGuide } from "@/content/relocationGuides";

export const newConstructionGuide: Pick<RelocationGuide, "title" | "tagline" | "cover"> & {
  slug: string;
  clickName: string;
  emailSubject: string;
  part: string;
  blurb: string;
  pdfUrl: string;
} = {
  slug: "newconstruction",
  clickName: "New Construction",
  emailSubject: "Your New Construction guide",
  title: "New Construction vs Resale.",
  tagline: "How to compare a new build and a resale home on total cost, risk and what you actually get, before you sign anything.",
  blurb: "How to read a builder incentive, what each home really costs, and what to check before you sign.",
  part: "Buyer field guide",
  cover: "light",
  pdfUrl: "https://drive.google.com/uc?export=download&id=1jDs4O9LXKFxAhMstgPldYKD2unWm2ahf",
};

/** The FUB tag every New Construction guide lead gets (plus the channel Source). */
export const NEW_CONSTRUCTION_TAG = "New Construction Guide";

export const newConstructionChapters = [
  { n: "01", title: "The short answer", body: "Neither one wins every time. When new wins, when resale wins, and the rule for comparing them." },
  { n: "02", title: "Who you're really talking to", body: "Whose side the person at the model home desk is on, and why to bring your own agent on the first visit." },
  { n: "03", title: "Incentives and the lender", body: "Closing credits, rate buydowns and upgrade money, plus four questions to ask and a side by side to fill in." },
  { n: "04", title: "What each one really costs", body: "Lot premiums, the backyard, a new HOA, and what to watch on the resale side." },
  { n: "05", title: "Warranties and inspections", body: "Why a new home still needs an inspection, and when to schedule each one." },
  { n: "06", title: "The checklist", body: "A printable list to check off before you sign and again before you close." },
  { n: "07", title: "Making the call", body: "A simple rule for choosing, with a monthly cost worksheet for both homes." },
];

export const newConstructionTrade = {
  wins: [
    "A builder warranty and nothing major to replace",
    "Incentives and rate buydowns a seller can't match",
    "A layout you like without a remodel",
    "A builder with a reason to deal",
  ],
  loses: [
    "A finished backyard, pool or landscaping",
    "An established street and mature yards",
    "A fast closing on your own timeline",
    "Blinds and appliances, in many cases",
  ],
};
