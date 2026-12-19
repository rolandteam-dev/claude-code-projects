import { timingSafeEqual } from "crypto";

export function financeTokenConfigured(): string | null {
  const token = (process.env.BOOKS_API_TOKEN || "").trim();
  return token || null;
}

export function bearerToken(header: string | null): string | null {
  if (!header) return null;
  const [scheme, token] = header.split(" ");
  if (!scheme || scheme.toLowerCase() !== "bearer" || !token) return null;
  return token;
}

export function tokensMatch(got: string, expected: string): boolean {
  const left = Buffer.from(got);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
