/**
 * The free "Before You List" seller prep checklist offered from
 * guide.therolandteam.com/before-you-list (linked from the seller prep video).
 *
 * Same intake, FUB sourcing and email as the other topic guides; only the offer,
 * the tag and the copy differ. The PDF lives in Google Drive (anyone with the link).
 * Replacing a Drive file gives it a new id, so update pdfUrl when the PDF is revised.
 */
import type { RelocationGuide } from "@/content/relocationGuides";

export const sellerPrepGuide: Pick<RelocationGuide, "title" | "tagline" | "cover"> & {
  slug: string;
  clickName: string;
  emailSubject: string;
  part: string;
  blurb: string;
  pdfUrl: string;
} = {
  slug: "seller-prep",
  clickName: "Before You List",
  emailSubject: "Your Before You List checklist",
  title: "Before You List.",
  tagline: "Nine things to get rid of before you sell, plus a room by room checklist so you can actually get it done.",
  blurb: "Nine things to get rid of before you sell, with a room by room checklist you can print and tape to the fridge.",
  part: "Seller checklist",
  cover: "light",
  pdfUrl: "https://drive.google.com/uc?export=download&id=1hMRkDica-vW6oV292pYTz4Rq5e7z6KOG",
};

/** The FUB tag every Seller Prep guide lead gets (plus the channel Source). */
export const SELLER_PREP_TAG = "Seller Prep Guide";

export const sellerPrepChapters = [
  { n: "01", title: "The short answer", body: "Getting ready to sell is mostly about taking things away. Here is the whole list on one page, and where to start if you only have a weekend." },
  { n: "02", title: "Clear the floor and the closets", body: "Extra furniture and the overflow, with a four pile sort so it actually leaves the house." },
  { n: "03", title: "Personal stuff and the smell", body: "What to pack before the photographer shows up, and the friend test for the smell you can't notice." },
  { n: "04", title: "The little broken things", body: "What to fix before photos, what to skip, and the disclosure basics for Nevada." },
  { n: "05", title: "The front yard and what stays", body: "Curb appeal without new landscaping, and how to keep the chandelier from becoming an argument." },
  { n: "06", title: "What strangers shouldn't see", body: "Medication, cash, keys, firearms and paperwork, plus how to be showing ready on an hour's notice." },
  { n: "07", title: "The number in your head", body: "Why price is the most expensive item on the list, and how to let sold homes set it." },
  { n: "08", title: "Checklist and two weekend plan", body: "Every room on one printable sheet, and the order I would do it in." },
];

/** The nine things, in the guide's order. Shown on the landing page. */
export const sellerPrepNine = [
  { n: "1", title: "Extra furniture", body: "Take out about a third. Leave a clear path to every window and door." },
  { n: "2", title: "The overflow", body: "Closets, cabinets, pantry and garage down to about half full." },
  { n: "3", title: "The personal stuff", body: "Photos, trophies, collections. Let buyers picture their own couch." },
  { n: "4", title: "The smell", body: "You can't smell your own house. Find the source, don't cover it." },
  { n: "5", title: "The little broken things", body: "The drip, the stick, the burned out bulb. Fix them before photos." },
  { n: "6", title: "Front yard eyesores", body: "Anything dead, dirty or broken between the street and your door." },
  { n: "7", title: "What you're taking", body: "Anything attached that you plan to keep. Take it down or put it in writing." },
  { n: "8", title: "What strangers shouldn't see", body: "Medication, cash, keys, firearms and paperwork. Lock it up or move it." },
  { n: "9", title: "The number in your head", body: "The most expensive item on the list. Let sold homes set it, not a feeling." },
];
