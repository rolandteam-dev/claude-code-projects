/**
 * Agents with a personal page on therolandteam.com (AgentLoft). Each page
 * embeds the form served at /agent-form/<slug>, and a lead submitted there is
 * assigned in Follow Up Boss straight to that agent, with the Source "SOI",
 * regardless of the agent's lead-distribution pause. The FUB user id is the
 * `id` from FUB's /users list; keep this file in step with it.
 *
 * To add an agent: add a row, deploy, and embed /agent-form/<slug> on their
 * page. To retire one, delete the row (the form 404s and the endpoint
 * refuses the slug).
 */
export type AgentPage = {
  slug: string;
  name: string;
  /** Follow Up Boss user id the lead is assigned to. */
  fubUserId: number;
  /**
   * The agent's mailbox on therolandteam.com. The lead confirmation uses it
   * as Reply-To, and as From when that domain is the verified Resend domain.
   */
  email: string;
};

export const agentPages: AgentPage[] = [
  { slug: "eric-graham", name: "Eric Graham", fubUserId: 59, email: "eric@therolandteam.com" },
  { slug: "patty-cierley", name: "Patty Cierley", fubUserId: 93, email: "patty@therolandteam.com" },
  { slug: "kate-frihse", name: "Kate Frihse", fubUserId: 48, email: "kate@therolandteam.com" },
  { slug: "anthony-ma", name: "Anthony Ma", fubUserId: 110, email: "anthony@therolandteam.com" },
  { slug: "sylvia-landa", name: "Sylvia Landa", fubUserId: 45, email: "sylvia@therolandteam.com" },
  { slug: "nik-sharapov", name: "Nik Sharapov", fubUserId: 69, email: "nik@therolandteam.com" },
  { slug: "kenny-chung", name: "Kenny Chung", fubUserId: 20, email: "kenny@therolandteam.com" },
  { slug: "jason-shawver", name: "Jason Shawver", fubUserId: 82, email: "jasonshawver@therolandteam.com" },
  { slug: "lynda-hwang", name: "Lynda Hwang", fubUserId: 89, email: "lynda@therolandteam.com" },
  { slug: "misty-sumner", name: "Misty Sumner", fubUserId: 88, email: "misty@therolandteam.com" },
  { slug: "karen-lakes", name: "Karen Lakes", fubUserId: 94, email: "karen@therolandteam.com" },
  { slug: "martine-goldberg", name: "Martine Goldberg", fubUserId: 9, email: "martine@therolandteam.com" },
  { slug: "quetza-adame", name: "Quetza Adame", fubUserId: 95, email: "quetza@therolandteam.com" },
  { slug: "shantele-marcum", name: "Shantele Marcum", fubUserId: 113, email: "shantele@therolandteam.com" },
  { slug: "angel-angelov", name: "Angel Angelov", fubUserId: 81, email: "angel@therolandteam.com" },
  { slug: "nicole-miller", name: "Nicole Miller", fubUserId: 77, email: "nicole@therolandteam.com" },
  { slug: "liza-rivera", name: "Liza Rivera", fubUserId: 79, email: "liza@therolandteam.com" },
  { slug: "susette-hein", name: "Susette Hein", fubUserId: 92, email: "susette@therolandteam.com" },
  { slug: "jamie-zahorobsky", name: "Jamie Zahorobsky", fubUserId: 99, email: "jamie@therolandteam.com" },
  { slug: "tamika-rutledge", name: "Tamika Rutledge", fubUserId: 109, email: "tamikanicole@therolandteam.com" },
  { slug: "tamyra-roberts", name: "Tamyra Roberts", fubUserId: 115, email: "tamyra@therolandteam.com" },
];

export function getAgentPage(slug: string): AgentPage | undefined {
  return agentPages.find((a) => a.slug === slug);
}

/** FUB Source for every lead from an agent page. */
export const agentPageSource = "SOI";

/** Shown under the form; the visitor submitting is the opt-in, as on the site's other forms. */
export const agentFormConsent =
  "By submitting, you agree to be contacted by The Roland Team - LPT Realty by call, email, and text about real estate services. Reply STOP to opt out of texts or HELP for help. Message and data rates may apply; frequency varies. Consent is not a condition of buying or selling.";
