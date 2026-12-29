/**
 * The free "Before You List" seller prep checklist offered from
 * guide.therolandteam.com/seller-checklist (linked from the "9 things to get rid of before you sell" video).
 *
 * Same intake, FUB sourcing and email as the other topic guides; only the offer,
 * the tag and the copy differ. The PDF lives in Google Drive (anyone with the link).
 * Replacing a Drive file gives it a new id, so update pdfUrl when the PDF is revised.
 */
import type { RelocationGuide } from "@/content/relocationGuides";

export const sellerChecklistGuide: Pick<RelocationGuide, "title" | "tagline" | "cover"> & {
  part: string;
  blurb: string;
  pdfUrl: string;
} = {
  title: "Before You List.",
  tagline: "Nine things to get rid of before you sell, with a room by room checklist so you can get it done.",
  blurb: "Nine things to get rid of before you sell, with a room by room checklist, a what's staying list, a lock up list and a price worksheet.",
  part: "Seller checklist",
  cover: "dark",
  pdfUrl: "https://drive.google.com/uc?export=download&id=1PAejgosZnJr8-uP4JPkCb4zHzJJ19h6L",
};

/** The FUB tag every seller checklist lead gets (plus the channel Source). */
export const SELLER_CHECKLIST_TAG = "Seller Checklist Guide";

export const sellerChecklistChapters = [
  { n: "01", title: "The short answer", body: "Nine things to take out of the house, and the one to start with if you only have a weekend." },
  { n: "02", title: "Furniture and the overflow", body: "How much to take out, and how to get closets, the pantry and the garage down to about half full." },
  { n: "03", title: "Personal stuff and the smell", body: "What to pack before photos, and a friend test for the one thing you can't notice yourself." },
  { n: "04", title: "The little broken things", body: "What to fix, what to skip, and why you fix the leak instead of painting the stain." },
  { n: "05", title: "Outside, and what stays", body: "The front yard, plus a worksheet for what stays and what goes with you." },
  { n: "06", title: "Lock it up", body: "What strangers shouldn't see, and a checklist for before every showing." },
  { n: "07", title: "The number in your head", body: "A price worksheet built on sold, active, pending and expired homes, not a feeling." },
  { n: "08", title: "Room by room, and a plan", body: "One printable sheet for every room, and a two weekend plan." },
];

export const sellerChecklistSwings = [
  { layer: "The house", title: "Space, light and care", body: "Buyers pay for all three. Most sellers bury them under things they were going to get rid of anyway." },
  { layer: "The paperwork", title: "What stays with the house", body: "Anything attached is expected to stay unless it's in writing. Settle it before photos, not at the walkthrough." },
  { layer: "The price", title: "The number in your head", body: "A cluttered house at the right price still gets people in the door. A perfect house at the wrong price just waits." },
];
