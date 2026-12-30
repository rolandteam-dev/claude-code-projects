/**
 * First name for a HomeAlerts greeting.
 *
 * Follow Up Boss often stores a placeholder instead of a real first name
 * ("No name", "Unknown", an email, a phone number). Those must not appear
 * in "Hi …,". Real names keep mixed capitalization and otherwise get a
 * simple leading capital so "MARY" and "mary" both read as "Mary".
 */

const PLACEHOLDER_NAMES = new Set([
  "no name",
  "noname",
  "unknown",
  "n/a",
  "na",
  "n.a",
  "n.a.",
  "none",
  "null",
  "undefined",
  "nil",
  "lead",
  "buyer",
  "seller",
  "contact",
  "customer",
  "client",
  "test",
  "firstname",
  "first name",
  "name",
  "there",
]);

function collapse(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/g, " ");
}

function placeholderKey(value: string): string {
  return collapse(value)
    .toLowerCase()
    .replace(/[_]+/g, " ")
    .replace(/\s+/g, " ");
}

function looksLikeEmail(value: string): boolean {
  return value.includes("@");
}

function looksLikePhoneOrDigits(value: string): boolean {
  const compact = value.replace(/[\s().+-]/g, "");
  if (!compact) return false;
  if (/^\d+$/.test(compact)) return true;
  const digits = value.replace(/\D/g, "");
  return digits.length >= 7 && digits.length >= compact.length - 1;
}

function hasLetter(value: string): boolean {
  return /\p{L}/u.test(value);
}

export function isPlaceholderFirstName(value: string | null | undefined): boolean {
  const collapsed = collapse(value ?? "");
  if (!collapsed) return true;
  const key = placeholderKey(collapsed);
  const compact = key.replace(/[\s./'-]/g, "");
  if (PLACEHOLDER_NAMES.has(key) || PLACEHOLDER_NAMES.has(compact)) return true;
  if (looksLikeEmail(collapsed)) return true;
  if (looksLikePhoneOrDigits(collapsed)) return true;
  if (!hasLetter(collapsed)) return true;
  return false;
}

function titleCaseName(value: string): string {
  return value
    .toLowerCase()
    .replace(/(^|[\s'-])(\p{L})/gu, (_match, sep: string, letter: string) => sep + letter.toUpperCase());
}

/** Display name for "Hi {name},". Missing or placeholder names become "there". */
export function greetingFirstName(value: string | null | undefined): string {
  const collapsed = collapse(value ?? "");
  if (isPlaceholderFirstName(collapsed)) return "there";
  const letters = collapsed.replace(/[^\p{L}]/gu, "");
  const mixed = /\p{Ll}/u.test(letters) && /\p{Lu}/u.test(letters);
  return mixed ? collapsed : titleCaseName(collapsed);
}
