/**
 * Owner rule for the homeowner / seller-report engine: only the first 5 digits
 * of a ZIP count. Follow Up Boss sends ZIP+4 as "89052-1234", "890521234", or
 * "89052 1234", and those must not miss the Nevada ^89\d{3}$ check.
 *
 * Returns the first 5 digits, or null when the value has fewer than 5 digits.
 */
export function normalizeZip(zip: string | null | undefined): string | null {
  if (zip == null) return null;
  const digits = String(zip).trim().replace(/\D/g, "");
  if (digits.length < 5) return null;
  return digits.slice(0, 5);
}

/**
 * What we persist. A readable ZIP is stored as 5 digits. A value with fewer
 * than 5 digits is kept trimmed so a short or junk ZIP still fails eligibility
 * the same way it did before this rule.
 */
export function storedZip(zip: string | null | undefined): string {
  return normalizeZip(zip) ?? (zip ?? "").trim();
}
