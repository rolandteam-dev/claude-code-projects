/**
 * Former teammates and the Slack deactivation date we know for each account.
 * Seeded into team_members (see src/lib/team/roster.ts). One row per Slack
 * member id — a person with two accounts has two rows, and the matcher uses
 * the earliest date.
 *
 * Molly Roland is included so the roster row exists, but excluded is true so
 * the Referral Watch matcher skips her. Mike should confirm that exclusion.
 *
 * Source: Slack admin billing Member Changes export. Do not treat single-token
 * names (no last name) as matchable; the matcher already ignores them.
 */
export type FormerDeparture = {
  slackId: string;
  name: string;
  /** YYYY-MM-DD, the Slack deactivation date. */
  departedAt: string;
  /** When true, the matcher never flags this person. */
  excluded: boolean;
};

export const formerDepartures: FormerDeparture[] = [
  { slackId: "U087CGRRURW", name: "Aaron Mazza", departedAt: "2025-01-12", excluded: false },
  { slackId: "U088PMLRNGH", name: "Aaron Mazza", departedAt: "2025-01-22", excluded: false },
  { slackId: "U0514M1HXJN", name: "Adam J Flores", departedAt: "2023-06-05", excluded: false },
  { slackId: "U07TV7EJD9R", name: "Alan Spano", departedAt: "2024-12-26", excluded: false },
  { slackId: "U03KUGU39L3", name: "Amber Holliday", departedAt: "2024-10-22", excluded: false },
  { slackId: "U06T6C5BX51", name: "Amber Mabry", departedAt: "2024-06-28", excluded: false },
  { slackId: "U0ARMRFBQUQ", name: "Andrea Stone", departedAt: "2026-04-20", excluded: false },
  { slackId: "U0AKAT4ARFC", name: "Andres Jensen", departedAt: "2026-06-12", excluded: false },
  { slackId: "U056CTPRW4U", name: "Anna Sirenko-Michaeli", departedAt: "2025-04-08", excluded: false },
  { slackId: "U03LJBP7SEL", name: "Annie Verruno", departedAt: "2023-02-27", excluded: false },
  { slackId: "U0814RNHKL4", name: "Antonija Markotic", departedAt: "2024-12-26", excluded: false },
  { slackId: "U061R9EJWAV", name: "Arturo Romero", departedAt: "2025-01-12", excluded: false },
  { slackId: "U055GUT5NNN", name: "Ashley Hickman", departedAt: "2023-07-18", excluded: false },
  { slackId: "U03KRM6PL3X", name: "Becca Stoker", departedAt: "2023-02-20", excluded: false },
  { slackId: "U093SEFR3PW", name: "Bernedette Schneider", departedAt: "2026-10-11", excluded: false },
  { slackId: "U050Y1XTP9C", name: "Betty Carvajal", departedAt: "2024-04-26", excluded: false },
  { slackId: "U0A9D3V6001", name: "Bradlee Evans", departedAt: "2026-05-26", excluded: false },
  { slackId: "U04REB5PFKM", name: "Brandi Slade", departedAt: "2024-06-28", excluded: false },
  { slackId: "U08M5LPEP8Q", name: "Brandon Keesee", departedAt: "2025-05-28", excluded: false },
  { slackId: "U04NB0R50AE", name: "Brandon Mindaros", departedAt: "2023-05-09", excluded: false },
  { slackId: "U053X08AVC5", name: "Brandon Mindaros", departedAt: "2024-06-28", excluded: false },
  { slackId: "U08QMT4JZH9", name: "Brett Smith", departedAt: "2026-09-16", excluded: false },
  { slackId: "U09445ZMRDX", name: "Bruce Schneider", departedAt: "2026-10-11", excluded: false },
  { slackId: "U09604P8KNE", name: "C.C. McCandless", departedAt: "2026-01-21", excluded: false },
  { slackId: "U0AJKFTEXUN", name: "Calvin Taumua", departedAt: "2026-06-22", excluded: false },
  { slackId: "U05GQQMTK3K", name: "Camille Johns", departedAt: "2024-06-19", excluded: false },
  { slackId: "U04NFD7UCSW", name: "Cassidy Torres", departedAt: "2024-06-28", excluded: false },
  { slackId: "U03KN0SBWKY", name: "Charmaine Kryszczuk", departedAt: "2024-09-06", excluded: false },
  { slackId: "U0B6C8D5ARH", name: "Courtney Wilkinson", departedAt: "2026-10-28", excluded: false },
  { slackId: "U0A5QER8BAM", name: "Crystal Sanchez", departedAt: "2026-01-15", excluded: false },
  { slackId: "U07S196E0KY", name: "Dan French", departedAt: "2024-11-06", excluded: false },
  { slackId: "U091DRM5FGQ", name: "Darren Wu", departedAt: "2026-04-29", excluded: false },
  { slackId: "U05ES6G7XA6", name: "Deniece Glacee", departedAt: "2023-06-30", excluded: false },
  { slackId: "U0AUZJUS596", name: "Diane Worden", departedAt: "2026-04-29", excluded: false },
  { slackId: "U08E9JM7RDE", name: "Dylan Walling", departedAt: "2025-12-15", excluded: false },
  { slackId: "U04GSTUBKB9", name: "Ellis Gonzalez", departedAt: "2023-03-06", excluded: false },
  { slackId: "U0530CQSPSA", name: "Gabriel Santana", departedAt: "2025-02-11", excluded: false },
  { slackId: "U03L78TCYG1", name: "Gage Fleming", departedAt: "2024-02-25", excluded: false },
  { slackId: "U05DA2LEM0B", name: "Gina Perry", departedAt: "2023-08-02", excluded: false },
  { slackId: "U09MY7P91L6", name: "Ginger Pace", departedAt: "2026-10-28", excluded: false },
  { slackId: "U0BPF3NTY59", name: "Glendy Garcia", departedAt: "2026-08-25", excluded: false },
  { slackId: "U0B6KB7RFGR", name: "Itzel Tesfaye", departedAt: "2026-07-06", excluded: false },
  { slackId: "U03KUGV1LLT", name: "Ivrianna Bernal", departedAt: "2023-02-26", excluded: false },
  { slackId: "U0ARDF28A74", name: "Jahshua brown waduud", departedAt: "2026-07-20", excluded: false },
  { slackId: "U06FCFTSKKN", name: "jaime", departedAt: "2024-01-30", excluded: false },
  { slackId: "U09J5TDSCTG", name: "James Clark", departedAt: "2026-01-19", excluded: false },
  { slackId: "U06EVFSLXK9", name: "Jamie Dunn", departedAt: "2024-06-28", excluded: false },
  { slackId: "U0742UY2QF8", name: "Jan Lambert Munoz", departedAt: "2024-11-17", excluded: false },
  { slackId: "U07RJN1EACR", name: "Jane Marroquin", departedAt: "2025-01-15", excluded: false },
  { slackId: "U04NPQN7JE5", name: "Janelle Pittman", departedAt: "2024-06-28", excluded: false },
  { slackId: "U03S2EV8T35", name: "Jarvis Jay Luzadas", departedAt: "2025-09-17", excluded: false },
  { slackId: "U05KCK0R0Q7", name: "Jason Leary", departedAt: "2024-09-06", excluded: false },
  { slackId: "U03KUGTNB6F", name: "Jason Schifrin", departedAt: "2025-10-01", excluded: false },
  { slackId: "U08S7FPMZP1", name: "Jayce Weinmann", departedAt: "2025-07-02", excluded: false },
  { slackId: "U090L40AJBZ", name: "jb", departedAt: "2025-09-04", excluded: false },
  { slackId: "U07C39W1RTK", name: "Jennica Lindqvist", departedAt: "2024-08-29", excluded: false },
  { slackId: "U0AQRGMC35L", name: "Jesse Stone", departedAt: "2026-04-20", excluded: false },
  { slackId: "U03LJBP0J3A", name: "Joel Adams", departedAt: "2024-04-11", excluded: false },
  { slackId: "U051DNKBSQL", name: "josh connery", departedAt: "2023-05-09", excluded: false },
  { slackId: "U06HVLDHHR7", name: "Justin Willmon", departedAt: "2025-12-05", excluded: false },
  { slackId: "U089S3MBSF7", name: "Katalin Laczkovics", departedAt: "2025-04-29", excluded: false },
  { slackId: "U04QURZBP7S", name: "Kelly Dooling", departedAt: "2023-04-13", excluded: false },
  { slackId: "U03KUHQ81K4", name: "Kendra Steinberger", departedAt: "2023-01-27", excluded: false },
  { slackId: "U0954T6TCP3", name: "Kenia Pardo-Moscoso", departedAt: "2025-09-04", excluded: false },
  { slackId: "U07J4EEVBND", name: "Lilia Bright", departedAt: "2025-04-08", excluded: false },
  { slackId: "U09A3CXQ54M", name: "Lindsay L. Timm", departedAt: "2026-01-23", excluded: false },
  { slackId: "U063XGGK29K", name: "Logan Ostrea", departedAt: "2024-01-09", excluded: false },
  { slackId: "U06UNMX07EY", name: "Lucy Bouza", departedAt: "2024-04-19", excluded: false },
  { slackId: "U04NB3FFATU", name: "Makenna Pittman", departedAt: "2024-06-28", excluded: false },
  { slackId: "U0BKS5SCPGX", name: "maria", departedAt: "2026-11-23", excluded: false },
  { slackId: "U084CV7E18W", name: "Michael Holman", departedAt: "2025-05-15", excluded: false },
  { slackId: "U03KUGTDSCB", name: "Molly Roland", departedAt: "2024-01-18", excluded: true },
  { slackId: "U071KVAK942", name: "Oryan Rodriguez", departedAt: "2024-05-11", excluded: false },
  { slackId: "U0A4XFTLW5Q", name: "Patricia Smith", departedAt: "2026-01-15", excluded: false },
  { slackId: "U0C1KL74J81", name: "Paul Arroyo", departedAt: "2026-10-19", excluded: false },
  { slackId: "U09JR3GEZ37", name: "Pauline Aguilera", departedAt: "2025-10-11", excluded: false },
  { slackId: "U05GC2K2KS7", name: "Renée Jars", departedAt: "2024-01-18", excluded: false },
  { slackId: "U07FCBL566T", name: "Ronald Krell", departedAt: "2024-08-29", excluded: false },
  { slackId: "U07U89L48V7", name: "Royann Robins", departedAt: "2024-11-18", excluded: false },
  { slackId: "U03KE0XT91V", name: "Ryan Donahue", departedAt: "2022-07-16", excluded: false },
  { slackId: "U03KX117EVA", name: "Ryan Williams", departedAt: "2024-10-09", excluded: false },
  { slackId: "U09MQP7AFPE", name: "Sasha Richard", departedAt: "2026-01-15", excluded: false },
  { slackId: "U07USSR5EFR", name: "Saudra", departedAt: "2026-04-13", excluded: false },
  { slackId: "U03L78SVB2M", name: "Sheri Paul", departedAt: "2022-06-20", excluded: false },
  { slackId: "U08DYJFGE6Q", name: "Shima Shadmani", departedAt: "2025-03-29", excluded: false },
  { slackId: "U0847NCH6GK", name: "Sonja", departedAt: "2025-01-28", excluded: false },
  { slackId: "U03KX109KV2", name: "Tannyr Catlin", departedAt: "2022-09-07", excluded: false },
  { slackId: "U079LC17J3W", name: "Tara Goldberg", departedAt: "2025-07-28", excluded: false },
  { slackId: "U071GGBTSMT", name: "Teresa", departedAt: "2024-08-10", excluded: false },
  { slackId: "U091DRMU4EL", name: "Theresa Ballentine", departedAt: "2026-01-15", excluded: false },
  { slackId: "U05502K807J", name: "Tiana Joy Jimenez", departedAt: "2023-05-18", excluded: false },
  { slackId: "U07C6QDH4CV", name: "William Crawford", departedAt: "2025-12-05", excluded: false },
  { slackId: "U09FCA88VJS", name: "Yajaira Grimaldo", departedAt: "2025-11-20", excluded: false },
  { slackId: "U07HK3D1J0Z", name: "Yanette Melendez", departedAt: "2024-10-02", excluded: false },
  { slackId: "U03KUKUU0F4", name: "Zach Hare", departedAt: "2024-04-04", excluded: false },
];
