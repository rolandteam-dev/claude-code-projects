/**
 * The free Summerlin buyer field guide offered from
 * guide.therolandteam.com/summerlin (linked from the Summerlin video).
 *
 * One guide, one form. Same intake, FUB sourcing and email as the relocation
 * guides; only the offer, the tag and the copy differ. The PDF lives in
 * Google Drive (anyone with the link). To update the guide, replace the file
 * in Drive in place and the link keeps working.
 */
import type { RelocationGuide } from "@/content/relocationGuides";

export const summerlinGuide: Pick<RelocationGuide, "title" | "tagline" | "cover"> & {
  slug: string;
  clickName: string;
  emailSubject: string;
  part: string;
  blurb: string;
  pdfUrl: string;
} = {
  slug: "summerlin",
  clickName: "Summerlin",
  emailSubject: "Your Summerlin guide",
  title: "Summerlin, honestly.",
  tagline: "The villages, the real monthly costs, and the stuff nobody puts on the listing.",
  blurb: "The villages, the three layers of costs, new build vs resale, and a checklist to take on every tour.",
  part: "Buyer field guide",
  cover: "dark",
  pdfUrl: "https://drive.google.com/uc?export=download&id=1sE64GIh0AL0Kmq6Nm2enp5azxGC2Pf7v",
};

/** The FUB tag every Summerlin guide lead gets (plus the channel Source). */
export const SUMMERLIN_TAG = "Summerlin Guide";

export const summerlinChapters = [
  {
    n: "01",
    title: "Is Summerlin your kind of place?",
    body: "The villages side by side, who each one fits, and who it probably does not.",
  },
  {
    n: "02",
    title: "How Summerlin works",
    body: "How a master plan is put together, and how to match a pocket to what your Saturday looks like.",
  },
  {
    n: "03",
    title: "What it really costs",
    body: "Three layers: the master association, the village HOA, and the SID/LID that is not on the listing. With a worksheet for the home you are looking at.",
  },
  {
    n: "04",
    title: "New build or resale?",
    body: "How each one shops and negotiates, and the questions to ask before you walk into a model home.",
  },
  {
    n: "05",
    title: "Daily life and where locals eat",
    body: "Trails, Red Rock, Downtown Summerlin, and the dinner spots people actually go back to.",
  },
  {
    n: "06",
    title: "Test drive it, then compare",
    body: "A two day plan to find out if it is your place, a Summerlin vs Henderson side by side, and a checklist for every tour.",
  },
];

export const summerlinCosts = [
  { layer: "Layer 1", title: "Master association", body: "Everyone in Summerlin pays it. It covers parks, trails and common areas." },
  { layer: "Layer 2", title: "Village or area HOA", body: "On top of the master fee, and it swings a lot from one neighborhood to the next." },
  { layer: "Layer 3", title: "Special assessment (SID/LID)", body: "A bond for roads and utilities. It shows up on the property tax bill, and it often is not on the listing." },
];
