/**
 * Address matching for Property Intelligence and Segment Watch.
 *
 * MLS street lines include direction, suffix, and unit — the same pieces the
 * website formatter uses — so "4131 North Lamont Street" lines up with Follow
 * Up Boss. A second key ignores spacing ("Stone Heather" / "Stoneheather")
 * and treats direction and street-type abbreviations as the same word.
 *
 * A blank ZIP is recovered from the end of the address text ("… NV 89130").
 * The leading street number is never used as a ZIP.
 */
import { normalizeZip } from "@/lib/homeowners/zip";

export type StreetParts = {
  streetNumber?: unknown;
  streetDirection?: unknown;
  streetName?: unknown;
  street?: unknown;
  streetSuffix?: unknown;
  unitNumber?: unknown;
  unit?: unknown;
  unparsedAddress?: unknown;
  address?: unknown;
};

export type MatchContact = {
  token: string;
  firstName: string;
  lastName: string;
  email: string;
  phone?: string;
  fubPersonId?: string;
};

export type MatchableAddress = {
  street: string;
  city?: string;
  state?: string;
  zip?: string;
};

export type MatchRow = MatchContact & {
  address?: string;
  city?: string;
  state?: string;
  zip?: string;
  addresses?: MatchableAddress[];
};

export type MatchIndex = {
  strict: Map<string, MatchContact | null>;
  loose: Map<string, MatchContact | null>;
  /** Homeowners that produced at least one usable key. */
  indexed: number;
};

const SUFFIX =
  /\b(avenue|ave|street|st|drive|dr|lane|ln|road|rd|court|ct|boulevard|blvd|way|circle|cir|place|pl|parkway|pkwy|terrace|ter|highway|hwy|trail|trl|loop|cove|cv)\b/g;

const DIRECTION =
  /\b(northeast|northwest|southeast|southwest|north|south|east|west)\b/g;

const DIR: Record<string, string> = {
  northeast: "ne",
  northwest: "nw",
  southeast: "se",
  southwest: "sw",
  north: "n",
  south: "s",
  east: "e",
  west: "w",
};

function clean(value: unknown): string {
  return String(value ?? "").trim();
}

function escapeReg(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Street line: number, direction, name, suffix, then unit. */
export function formatStreetLine(addr: StreetParts | null | undefined): string {
  if (!addr) return "";
  const number = clean(addr.streetNumber);
  const direction = clean(addr.streetDirection);
  const name = clean(addr.streetName ?? addr.street);
  const suffix = clean(addr.streetSuffix);
  const unit = clean(addr.unitNumber ?? addr.unit);
  const nameHasDirection =
    !!direction && new RegExp(`\\b${escapeReg(direction)}\\b`, "i").test(name);
  const parts = [number, nameHasDirection ? "" : direction, name].filter(Boolean);
  if (suffix && !new RegExp(`\\b${escapeReg(suffix)}\\b`, "i").test(name)) parts.push(suffix);
  let line = parts.join(" ").trim();
  if (unit) {
    const bare = unit
      .replace(/^#/, "")
      .replace(/^(?:apartment|apt|suite|ste|unit)\s+/i, "")
      .trim();
    if (bare && !new RegExp(`\\b${escapeReg(bare)}\\b`, "i").test(line)) {
      line = `${line} #${bare}`.trim();
    }
  }
  if (line) return line;
  return clean(addr.unparsedAddress || addr.address);
}

/** Lowercase, collapse direction words, strip punctuation and street suffixes. Unit numbers stay. */
export function normStreet(s: string): string {
  return (s || "")
    .toLowerCase()
    .replace(/#/g, " unit ")
    .replace(/[.,]/g, " ")
    .replace(/\b(apartment|apt|suite|ste|unit)\b/g, "unit")
    .replace(/\b(?:unit\s+)+/g, "unit ")
    .replace(DIRECTION, (word) => DIR[word] ?? word)
    .replace(SUFFIX, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Drop a trailing ", City, ST 89130" so a ZIP recovered from the line is not
 * also part of the street key. A trailing unit after a comma stays.
 */
export function streetCore(street: string): string {
  let core = (street || "").trim();
  core = core.replace(/(?:,|\s)\s*[A-Za-z]{2}\s+\d{5}(?:-\d{4})?\s*$/i, "");
  core = core.replace(/,\s*(?!unit\b|apt\b|apartment\b|suite\b|ste\b|#)[^,]+$/i, "");
  return core.trim();
}

/** Split "807 Pine Flower Court" into number + the rest. */
export function splitAddr(full: string): { num: string; street: string } {
  const m = (full || "").trim().match(/^(\d+)\s+(.*)$/);
  return m ? { num: m[1], street: m[2] } : { num: "", street: (full || "").trim() };
}

/**
 * Five-digit ZIP from the field, otherwise a ZIP at the end of the address
 * text. "8216 Stone Heather Ct, Las Vegas, NV 89144" → "89144".
 */
function zipAtEnd(text: string): string {
  const m = (text || "").match(/(?:^|[\s,])(?:[A-Za-z]{2}\s+)?(\d{5})(?:-\d{4})?\s*$/);
  return m ? m[1] : "";
}

export function recoverZip(street: string, zip?: string | null, city = "", state = ""): string {
  const direct = normalizeZip(zip);
  if (direct) return direct;
  // The street line is checked on its own first. Appending city and state
  // would hide a ZIP that already sits at the end of the street.
  return zipAtEnd(street) || zipAtEnd([street, city, state].filter(Boolean).join(" "));
}

/** Strict key, plus a spacing-insensitive key when the street still has spaces. */
export function matchKeys(
  street: string,
  zip?: string | null,
  city = "",
  state = "",
): { strict: string; loose: string } {
  const { num, street: rest } = splitAddr(streetCore(street));
  const z = recoverZip(street, zip, city, state);
  const n = num.trim();
  const s = normStreet(rest);
  if (!n || !s || !/^\d{5}$/.test(z)) return { strict: "", loose: "" };
  const strict = `${n}|${s}|${z}`;
  // Always keep the spacing-insensitive key. A compact street ("stoneheather")
  // has the same strict and loose key; a spaced one ("stone heather") does not.
  const loose = `${n}|${s.replace(/\s+/g, "")}|${z}`;
  return { strict, loose };
}

/** Match key: street number + normalized street + 5-digit ZIP. */
export function keyOf(numPart: string, street: string, zip: string): string {
  const z = recoverZip(`${numPart} ${street}`.trim(), zip);
  const n = (numPart || "").trim();
  const s = normStreet(streetCore(street));
  if (!n || !s || !/^\d{5}$/.test(z)) return "";
  return `${n}|${s}|${z}`;
}

function remember(map: Map<string, MatchContact | null>, key: string, contact: MatchContact) {
  if (!key) return;
  const prev = map.get(key);
  if (prev === undefined) map.set(key, contact);
  else if (prev && prev.token !== contact.token) map.set(key, null);
}

function contactOf(row: MatchRow): MatchContact {
  return {
    token: row.token,
    firstName: row.firstName,
    lastName: row.lastName,
    email: row.email,
    phone: row.phone,
    fubPersonId: row.fubPersonId,
  };
}

function addressesOf(row: MatchRow): MatchableAddress[] {
  const listed = (row.addresses ?? []).filter((a) => (a.street || "").trim());
  if (listed.length) return listed;
  if ((row.address || "").trim()) {
    return [{ street: row.address || "", city: row.city, state: row.state, zip: row.zip }];
  }
  return [];
}

/** Index every stored address. A loose key shared by two people is dropped. */
export function indexMatchRows(rows: MatchRow[]): MatchIndex {
  const strict = new Map<string, MatchContact | null>();
  const loose = new Map<string, MatchContact | null>();
  let indexed = 0;
  for (const row of rows) {
    const contact = contactOf(row);
    let hit = false;
    for (const addr of addressesOf(row)) {
      const keys = matchKeys(addr.street, addr.zip, addr.city || "", addr.state || "");
      if (!keys.strict) continue;
      hit = true;
      remember(strict, keys.strict, contact);
      remember(loose, keys.loose, contact);
    }
    if (hit) indexed++;
  }
  return { strict, loose, indexed };
}

/** Strict key first. The spacing-insensitive key is used only when it is unique. */
export function lookupMatch(
  index: MatchIndex,
  street: string,
  zip?: string | null,
  city = "",
  state = "",
): MatchContact | undefined {
  const keys = matchKeys(street, zip, city, state);
  if (!keys.strict) return undefined;
  const exact = index.strict.get(keys.strict);
  if (exact) return exact;
  const fuzzy = index.loose.get(keys.loose);
  return fuzzy || undefined;
}
