/**
 * Extract the real end-user IP for Repliers' firewall.
 *
 * Next.js / Vercel sit behind a trusted proxy, so the browser IP arrives in
 * X-Forwarded-For (and Vercel's x-real-ip / x-vercel-forwarded-for). We pick
 * the first public address and forward it as `x-repliers-forwarded-for`.
 * Never send a private, loopback, or proxy hop — Repliers would ban that
 * single IP and block every visitor at once.
 */

const IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/;
const IPV6 = /^[0-9a-fA-F:]+$/;

export function isValidIp(ip: string): boolean {
  if (IPV4.test(ip)) {
    return ip.split(".").every((octet) => {
      const n = Number(octet);
      return Number.isInteger(n) && n >= 0 && n <= 255;
    });
  }
  return ip.includes(":") && IPV6.test(ip) && ip.length <= 45;
}

export function isPrivateIp(ip: string): boolean {
  const bare = ip.replace(/^::ffff:/i, "");
  return (
    /^10\./.test(bare) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(bare) ||
    /^192\.168\./.test(bare) ||
    /^169\.254\./.test(bare) ||
    bare === "127.0.0.1" ||
    bare === "::1" ||
    bare === "0.0.0.0" ||
    /^fc/i.test(bare) ||
    /^fd/i.test(bare) ||
    /^fe80:/i.test(bare)
  );
}

function normalizeIp(raw: string): string {
  return raw.trim().replace(/^\[|\]$/g, "").replace(/^::ffff:/i, "");
}

function headerValue(
  headers: Headers | Record<string, string | string[] | undefined>,
  name: string,
): string {
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name) ?? "";
  }
  const rec = headers as Record<string, string | string[] | undefined>;
  const v = rec[name] ?? rec[name.toLowerCase()];
  return Array.isArray(v) ? v.join(",") : (v ?? "");
}

function splitChain(value: string): string[] {
  return value
    .split(",")
    .map(normalizeIp)
    .filter(Boolean);
}

/**
 * First public IP from the proxy chain, else the first hop, else "".
 * Empty is acceptable in local dev (no proxy); production must log a real client IP.
 */
export function extractClientIp(
  headers: Headers | Record<string, string | string[] | undefined>,
): string {
  const chains = [
    headerValue(headers, "x-forwarded-for"),
    headerValue(headers, "x-vercel-forwarded-for"),
    headerValue(headers, "x-real-ip"),
    headerValue(headers, "cf-connecting-ip"),
  ];
  const ips = chains.flatMap(splitChain);
  return ips.find((ip) => isValidIp(ip) && !isPrivateIp(ip)) ?? "";
}

/** Headers to spread onto an end-user Repliers request. Empty IP → omit the header. */
export function repliersForwardedForHeader(ip: string): Record<string, string> {
  const clean = normalizeIp(ip);
  if (!clean || !isValidIp(clean) || isPrivateIp(clean)) return {};
  return { "x-repliers-forwarded-for": clean };
}
