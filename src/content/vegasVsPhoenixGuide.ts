/**
 * The free "Vegas or Phoenix?" side by side guide offered from
 * guide.therolandteam.com/vegas-vs-phoenix (linked from the Las Vegas vs Phoenix video).
 *
 * Same intake, FUB sourcing and email as the other topic guides; only the offer,
 * the tag and the copy differ. The PDF lives in Google Drive (anyone with the link).
 * Replacing a Drive file gives it a new id, so update pdfUrl when the PDF is revised.
 */
import type { RelocationGuide } from "@/content/relocationGuides";

export const vegasVsPhoenixGuide: Pick<RelocationGuide, "title" | "tagline" | "cover"> & {
  slug: string;
  clickName: string;
  emailSubject: string;
  part: string;
  blurb: string;
  pdfUrl: string;
} = {
  slug: "vegasvsphoenix",
  clickName: "Vegas or Phoenix",
  emailSubject: "Your Vegas or Phoenix guide",
  title: "Vegas or Phoenix?",
  tagline: "A side by side guide to taxes, bills, heat, water and paychecks, so you can run both cities with your own numbers.",
  blurb: "A side by side guide to taxes, bills, heat, water and paychecks, with worksheets so you can run both cities with your own numbers.",
  part: "Side by side guide",
  cover: "dark",
  pdfUrl: "https://drive.google.com/uc?export=download&id=1a_6lenQIFLyFrscpR2DJEFeouj4Jz_fB",
};

/** The FUB tag every Vegas or Phoenix guide lead gets (plus the channel Source). */
export const VEGAS_VS_PHOENIX_TAG = "Vegas vs Phoenix Guide";

export const vegasVsPhoenixChapters = [
  { n: "01", title: "The short answer", body: "Who tends to fit Las Vegas, who tends to fit Phoenix, and the one reason for moving people regret most." },
  { n: "02", title: "Price and the median trap", body: "Why a headline median can mislead, and how to compare what your budget buys in the areas you would actually live." },
  { n: "03", title: "Taxes, side by side", body: "Income, sales, property and car taxes in one table, plus a rough worksheet for your own income." },
  { n: "04", title: "The bills nobody compares", body: "Power, the pool, HOA dues, gated streets and insurance, with a monthly worksheet for each home." },
  { n: "05", title: "Heat and water", body: "How both cities handle summer, and the Colorado River questions to ask about any home." },
  { n: "06", title: "Your paycheck and the two trip test", body: "Why income decides this more than any tax, and how to visit both cities like a resident." },
];

export const vegasVsPhoenixSwings = [
  { layer: "The paycheck", title: "The tax savings were real", body: "They just weren't big enough to cover a lower offer on the second job. Look at real openings before you pick a city." },
  { layer: "The bills", title: "The house wasn't the expensive part", body: "Power, dues and insurance can differ a lot between two homes a mile apart. Ask for the bills, not just the price." },
  { layer: "The water", title: "Nobody asked where it comes from", body: "Cuts to Colorado River deliveries start in 2027. Ask about the home's water, the watering rules and the yard." },
];
