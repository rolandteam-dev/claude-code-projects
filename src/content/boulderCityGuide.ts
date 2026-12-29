/**
 * The free "The Boulder City trade" buyer field guide offered from
 * guide.therolandteam.com/boulder-city (linked from the Boulder City video).
 *
 * Same intake, FUB sourcing and email as the relocation, Summerlin, gated and
 * investor guides; only the offer, the tag and the copy differ. The PDF lives in
 * Google Drive (anyone with the link). To update the guide, replace the file in
 * Drive in place and the link keeps working.
 */
import type { RelocationGuide } from "@/content/relocationGuides";

export const boulderGuide: Pick<RelocationGuide, "title" | "tagline" | "cover"> & {
  slug: string;
  clickName: string;
  emailSubject: string;
  part: string;
  blurb: string;
  pdfUrl: string;
} = {
  slug: "boulder",
  clickName: "Boulder City",
  emailSubject: "Your Boulder City guide",
  title: "The Boulder City trade.",
  tagline: "What you give up, what you get, and what to check before you write an offer in Nevada's small town by the dam.",
  blurb: "What you give up, what you get, and the checks to run before you write an offer in Boulder City.",
  part: "Buyer field guide",
  cover: "light",
  pdfUrl: "https://drive.google.com/uc?export=download&id=13NgqsMckUIszITWTXVu9D4JgKMVR__yf",
};

/** The FUB tag every Boulder City guide lead gets (plus the channel Source). */
export const BOULDER_TAG = "Boulder City Guide";

export const boulderChapters = [
  {
    n: "01",
    title: "The short answer",
    body: "Boulder City is a trade. What you give up, what you get, and who it fits, in one page.",
  },
  {
    n: "02",
    title: "The growth cap",
    body: "The 120 a year limit that explains the whole town, and an honest caution about what it does and doesn't promise.",
  },
  {
    n: "03",
    title: "The backyard and the town",
    body: "Lake Mead, Hemenway Park, the historic district, and the rules that come with an older address.",
  },
  {
    n: "04",
    title: "A Saturday in town",
    body: "Where to eat, what to see, and an honest note about how much a small downtown fills.",
  },
  {
    n: "05",
    title: "What you give up",
    body: "Choice, new homes and convenience, plus an older home inspection checklist.",
  },
  {
    n: "06",
    title: "What it costs to own",
    body: "Property tax, HOA, the city's own utilities, and a monthly numbers worksheet to fill in.",
  },
  {
    n: "07",
    title: "Before you write an offer",
    body: "A test drive weekend and a short pre-offer checklist that will save you money.",
  },
];

export const boulderTrade = {
  gets: [
    "A small town with a growth limit written into its code",
    "Lake Mead and Hoover Dam right there",
    "No HOA on most of old town (check each address)",
    "No gambling inside the city limits",
  ],
  gives: [
    "Choice, because very little gets built",
    "Newer homes, because new ones are rare and pricey",
    "Convenience, because you will drive",
    "Late night anything",
  ],
};
