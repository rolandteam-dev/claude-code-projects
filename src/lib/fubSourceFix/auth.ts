/**
 * Cron auth for the YouTube source fix. Vercel Cron sends
 * `Authorization: Bearer ${CRON_SECRET}`. A manual run may pass `?secret=`
 * instead. Both comparisons are constant-time. An unset secret refuses everyone.
 */
import { createHash, timingSafeEqual } from "crypto";

function sha(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export function cronAuthorized(
  authorization: string | null | undefined,
  querySecret: string | null | undefined,
  cronSecret: string | null | undefined,
): boolean {
  if (!cronSecret) return false;
  const headerOk = timingSafeEqual(sha(authorization ?? ""), sha(`Bearer ${cronSecret}`));
  const queryOk = timingSafeEqual(sha(querySecret ?? ""), sha(cronSecret));
  return headerOk || queryOk;
}
