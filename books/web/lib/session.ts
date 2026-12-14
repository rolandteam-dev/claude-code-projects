import { createHmac, timingSafeEqual } from "crypto";

export function devOpen(): boolean {
  return !process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.NODE_ENV !== "production";
}

export function signSession(email: string, secret: string): string {
  const payload = Buffer.from(
    JSON.stringify({ email, exp: Date.now() + 12 * 60 * 60 * 1000 }),
  ).toString("base64url");
  const sig = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function readSession(token: string | undefined, secret: string | null): string | null {
  if (!token || !secret || !token.includes(".")) return null;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return null;
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  const left = Buffer.from(sig);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString()) as {
      email?: string;
      exp?: number;
    };
    if (!data.exp || data.exp < Date.now()) return null;
    return data.email || null;
  } catch {
    return null;
  }
}
