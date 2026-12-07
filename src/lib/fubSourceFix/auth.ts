/**
 * Cron auth for the YouTube tag. Vercel Cron sends
 * `Authorization: Bearer ${CRON_SECRET}`. A query-string secret is not accepted:
 * it would land in access logs. An unset secret refuses everyone.
 */
import { createHash, timingSafeEqual } from "crypto";

function sha(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export function cronAuthorized(
  authorization: string | null | undefined,
  cronSecret: string | null | undefined,
): boolean {
  if (!cronSecret) return false;
  return timingSafeEqual(sha(authorization ?? ""), sha(`Bearer ${cronSecret}`));
}
