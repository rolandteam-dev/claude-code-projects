/**
 * The free "Don't Get Burned" buyer field guide offered from
 * guide.therolandteam.com/dont-get-burned (linked from the "Moving to Vegas 2027:
 * 6 things" video).
 *
 * Same intake, FUB sourcing and email as the other topic guides; only the offer,
 * the tag and the copy differ. The PDF lives in Google Drive (anyone with the link).
 * Replacing a Drive file gives it a new id, so update pdfUrl when the PDF is revised.
 */
import type { RelocationGuide } from "@/content/relocationGuides";

export const dontGetBurnedGuide: Pick<RelocationGuide, "title" | "tagline" | "cover"> & {
  part: string;
  blurb: string;
  pdfUrl: string;
} = {
  title: "Don't get burned.",
  tagline: "Six things to sort out before you move to Las Vegas, from the July heat to how your agent gets paid.",
  blurb: "Six things to sort out before a Las Vegas move, with a checklist on every page and questions to ask your agent before you sign.",
  part: "2027 move guide",
  cover: "dark",
  pdfUrl: "https://drive.google.com/uc?export=download&id=1w_bQ3nVNvYa98FnL_ZtlqAN6Pr9KMk1i",
};

/** The FUB tag every Don't Get Burned guide lead gets (plus the channel Source). */
export const DONT_GET_BURNED_TAG = "Move 2027 Guide";

export const dontGetBurnedChapters = [
  { n: "01", title: "Come in July", body: "Why one nice weather visit isn't enough, and what to check in the home when it's 110 outside." },
  { n: "02", title: "Rent first or buy first", body: "A simple way to decide, and why you shouldn't buy a house you only saw on video." },
  { n: "03", title: "Pick the area", body: "Summerlin, Henderson, North Las Vegas and Boulder City, and the questions that tell them apart." },
  { n: "04", title: "How your agent gets paid", body: "What changed in 2024, how it works now in five steps, and the gap nobody warns you about." },
  { n: "05", title: "No income tax, not no costs", body: "The property tax cap, the postcard you have to return, and a worksheet for your real monthly number." },
  { n: "06", title: "New build or resale", body: "How to tell which fits, and why to call your agent before you walk into a sales office." },
];

export const dontGetBurnedBurns = [
  { layer: "The heat", title: "You only visited in April", body: "Power bills and an old A/C are the surprises that show up in August. See the hard part before you sign." },
  { layer: "The fee", title: "Nobody explained the gap", body: "If the seller pays your agent less than your agreement says, you can owe the difference. Know the number first." },
  { layer: "The tax", title: "The postcard went in a drawer", body: "The property tax cap isn't automatic. You have to claim it after you close." },
];
