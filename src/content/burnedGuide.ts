/**
 * The free "Don't Get Burned" move guide offered from
 * guide.therolandteam.com/dont-get-burned (linked from the relocation and move videos).
 *
 * Same intake, FUB sourcing and email as the other guides; only the offer, the tag
 * and the copy differ. The PDF lives in Google Drive (anyone with the link). To update
 * the guide, replace the file in Drive in place and the link keeps working.
 */
import type { RelocationGuide } from "@/content/relocationGuides";

export const burnedGuide: Pick<RelocationGuide, "title" | "tagline" | "cover"> & {
  slug: string;
  clickName: string;
  emailSubject: string;
  part: string;
  blurb: string;
  pdfUrl: string;
} = {
  slug: "burned",
  clickName: "Don't Get Burned",
  emailSubject: "Your Don't Get Burned guide",
  title: "Don't Get Burned.",
  tagline: "Six things to sort out before you move to Las Vegas, from the July heat to how your agent gets paid.",
  blurb: "Six things to sort out before you move, from the July heat to how your agent gets paid, with a checklist on every page.",
  part: "Move guide",
  cover: "light",
  pdfUrl: "https://drive.google.com/uc?export=download&id=10LJXuNjzF_qCl0bnuQzB7mju68nko8A-",
};

/** The FUB tag every Don't Get Burned guide lead gets (plus the channel Source). No apostrophe, so it is safe in filters and links. */
export const BURNED_TAG = "Dont Get Burned Guide";

export const burnedChapters = [
  { n: "01", title: "The short answer", body: "Most people who move here are fine. The ones who get burned skipped one of six steps, and most cost nothing but a little time." },
  { n: "02", title: "Come in July", body: "See the heat, the power bill and the backyard at their worst before you sign anything." },
  { n: "03", title: "Rent first or buy first", body: "A simple way to sort it, plus the two numbers to compare." },
  { n: "04", title: "Pick the area for how you live", body: "Summerlin, Henderson, North Las Vegas and Boulder City, and the questions to ask about any area." },
  { n: "05", title: "Pre-approved and who pays", body: "How buyer agent pay works now, and the gap people don't see coming." },
  { n: "06", title: "No income tax, not no costs", body: "The property tax cap, the postcard, and a worksheet for your real monthly number." },
  { n: "07", title: "New construction or resale", body: "How to tell which one fits, and the one rule about sales offices." },
  { n: "08", title: "Questions for your agent", body: "Ask these before you sign with anyone, including us." },
];

/** The six steps, in the guide's order. Shown on the landing page. */
export const burnedSix = [
  { n: "1", title: "Visit in July or August", body: "See the worst of the heat before you sign anything, not the nice weather in April." },
  { n: "2", title: "Rent first or buy first", body: "Decide this early. It changes everything else on the list." },
  { n: "3", title: "Pick the area for how you live", body: "Summerlin, Henderson, North Las Vegas and Boulder City feel very different day to day." },
  { n: "4", title: "Get pre-approved, and know how your agent gets paid", body: "The rules changed in 2024. Know who pays your agent before you write an offer." },
  { n: "5", title: "Price the whole month", body: "No state income tax doesn't mean cheap. Add up every bill, not just the mortgage." },
  { n: "6", title: "New build or resale", body: "Call your agent before you walk into any sales office." },
];
