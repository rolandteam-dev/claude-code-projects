/**
 * YouTube relocation landing page (app.therolandteam.com/youtube/moving-to-las-vegas).
 *
 * The pinned video YmimHsVtOIo used to land on the AgentLoft guide, which
 * created every lead with source "TheRolandTeam.com". This page's form creates
 * the lead with source "YouTube" instead. Facts below are adapted from that
 * public guide. Nothing here adds a statistic the guide did not state.
 *
 * Copy rules: no em or en dashes, no emojis, no street address, no broker
 * title for Mike, no school-quality or neighborhood-steering language.
 */

export const YOUTUBE_PATH = "/youtube/moving-to-las-vegas";
export const YOUTUBE_ORIGIN = "https://app.therolandteam.com";
export const YOUTUBE_CANONICAL = `${YOUTUBE_ORIGIN}${YOUTUBE_PATH}`;

/** The video whose pinned link this page replaces. */
export const PINNED_VIDEO_ID = "YmimHsVtOIo";

/** Follow Up Boss source. Same spelling the guide page uses for YouTube. */
export const YOUTUBE_FUB_SOURCE = "YouTube";

/**
 * Same tags as guide.therolandteam.com when the channel is YouTube, so an
 * existing YouTube action plan still matches.
 */
export const YOUTUBE_FUB_TAGS = ["Relocation Guide", "YouTube"] as const;

export const youtubeContact = {
  phoneDisplay: "(702) 830-9366",
  phoneHref: "tel:+17028309366",
  email: "mike@therolandteam.com",
  privacyUrl: "https://www.therolandteam.com/privacy-policy",
  homesUrl: "https://www.therolandteam.com/homes",
  homeValueUrl: "https://www.therolandteam.com/home-value",
  contactUrl: "https://www.therolandteam.com/contact",
  legalName: "The Roland Team at LPT Realty",
  licenseLine: "Mike Roland, NV Lic. S.0177048. Brokerage: LPT Realty.",
};

/** Optional timeline. A value not in this list is dropped, never stored. */
export const timelineOptions = [
  "Just researching",
  "Within 30 days",
  "1 to 3 months",
  "3 to 6 months",
  "6 to 12 months",
  "Not sure yet",
] as const;

export const youtubeErrors = {
  firstName: "Please add your first name.",
  lastName: "Please add your last name.",
  email: "That email does not look right.",
  phone: "That phone number does not look right.",
  consent: "Please check the consent box so we can reach you.",
  invalid: "Invalid request",
  crm: "Something went wrong on our end. Please call us instead.",
};

export const youtubeConsent =
  "By submitting, you agree to be contacted by The Roland Team at LPT Realty by call, email, and text about real estate services. Reply STOP to opt out of texts or HELP for help. Message and data rates may apply. Message frequency varies. Consent is not a condition of buying or selling.";

export const youtubeSeo = {
  title: "Moving to Las Vegas? Start here.",
  description:
    "Deadlines, costs, and the valley map for a move to Las Vegas or Henderson. From The Roland Team at LPT Realty.",
};

export const youtubeCopy = {
  eyebrow: "Las Vegas and Henderson",
  h1: "Moving to Las Vegas? Start here.",
  lede:
    "The practical one and the fun one. The Relocation Starter Kit covers what actually changes when you move to Southern Nevada. The legal deadlines, the two costs out-of-state buyers never see coming, and the eight areas most people end up choosing between. The Locals' Las Vegas covers where residents really eat, swim, hike, and take their visitors.",
  ledeFollow:
    "Written by a Las Vegas team that does this every week. Both guides are emailed to you, and they open on the next page.",
  insideEyebrow: "What is inside",
  insideTitle: "The specific things that cost relocating buyers money here.",
  localsTitle: "Plus: The Locals' Las Vegas",
  localsBody:
    "A second guide, included. Chinatown and Water Street, the neighborhood casinos, the water parks and the GVR pool, a month-by-month heat calendar, and what to do when your visitors land. Not one Strip recommendation in it.",
  whyEyebrow: "Why we made this",
  whyTitle: "Weather, casinos, and no state income tax.",
  whyBody:
    "None of that is what costs you money. What costs you money is a tax cap that quietly resets when you record a trust, an assessment on your street that nobody mentioned, a second-year tax bill on a new build that is higher than the first, and a five-day window to walk away from an HOA that expires while you are reading the wrong documents. Those are the parts we put in writing.",
  formEyebrow: "Your move",
  formTitle: "Get both guides",
  formBody:
    "We email both guides and open them on the next page. We follow up once if you have questions. If you would rather just read, that is completely fine.",
  submit: "Send me both guides",
  sending: "Sending...",
  formNote: "Both guides, in your inbox and on the next page.",
  cta: "Get both guides",
  callLabel: "Call or text",
  thankYouEyebrow: "You're in",
  thankYouTitle: "Thank you.",
  thankYouNamed: "Thank you, {name}.",
  thankYouBody: "Both guides are on the way to your inbox. You can also open them here.",
  readOnline: "Read online",
  downloadPdf: "Download PDF",
  combinedPdf: "Download both guides as a single PDF",
  nextLabel: "When you are ready",
  homesLabel: "Search homes",
  contactLabel: "Contact the team",
  homeValueLabel: "What is your home worth",
  firstName: "First name",
  lastName: "Last name",
  email: "Email",
  phone: "Phone",
  timeline: "When are you moving?",
  timelinePlaceholder: "Choose one",
  optional: "optional",
  moveFrom: "Moving from",
  moveFromPlaceholder: "City or state",
  equalHousing: "Equal Housing Opportunity",
  privacy: "Privacy",
};

export const youtubeSections = [
  {
    n: "01",
    title: "Your first 30 days",
    body: "Nevada gives new residents a 30-day clock on a driver license and vehicle registration. What to bring, what the emissions and VIN inspection require, and why the first registration bill is bigger than people budget.",
  },
  {
    n: "02",
    title: "What it really costs to own here",
    body: "No state income tax is the easy part. The 3% property tax cap, how a routine trust filing can reset it, and the SID/LID assessment that is not on the listing sheet and is not in the mortgage payment.",
  },
  {
    n: "03",
    title: "A plain-English map of the valley",
    body: "Summerlin, Green Valley, Anthem, Inspirada, Cadence, Southern Highlands, Skye Canyon, Lake Las Vegas, and more. What each one trades away, and the commute question to answer before you pick one.",
  },
  {
    n: "04",
    title: "Schools, and the 2026 rule change",
    body: "Nevada open enrollment law changes how you should house-hunt with kids. Apply first, then buy. There is a window you cannot miss.",
  },
  {
    n: "05",
    title: "How to buy from 1,500 miles away",
    body: "The sequence that works in one or two trips instead of five, what to verify in writing before you are past your contingencies, and the five-day HOA cancellation right most buyers never use.",
  },
  {
    n: "06",
    title: "A 90-day checklist",
    body: "Everything above, in order, with the deadlines attached.",
  },
] as const;
