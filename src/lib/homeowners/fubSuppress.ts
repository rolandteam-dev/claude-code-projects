/**
 * Live Follow Up Boss do-not-mail check, for the moment just before an
 * automated email goes out.
 *
 * The homeowner store keeps a copy of each contact's suppression state
 * (`suppressedReason`), refreshed by the FUB webhook, the 30-minute poll and
 * the weekly sync. That copy can be minutes to days old, so the weekly digest
 * also asks FUB directly: a tag added this morning stops tonight's email.
 *
 * Fails closed. If FUB cannot be asked (no key, an error, the contact is gone)
 * the answer is "unknown" and the caller must not send; the contact stays due
 * and is tried again next run.
 */
import { FUB_BASE, fubHeaders } from "./fubMap";
import { suppressionReason } from "./suppression";

export type FubCheck =
  | { status: "clear" }
  | { status: "suppressed"; reason: string }
  | { status: "unknown"; reason: string };

/** `HOMEOWNER_FUB_RECHECK="false"` turns the live check off (the stored flag still applies). */
export function liveRecheckEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.HOMEOWNER_FUB_RECHECK !== "false";
}

export async function checkFubSuppression(
  personId: string,
  fetchImpl: typeof fetch = fetch,
  env: Record<string, string | undefined> = process.env
): Promise<FubCheck> {
  const key = env.FUB_API_KEY;
  if (!key) return { status: "unknown", reason: "FUB_API_KEY not set" };
  if (!personId) return { status: "unknown", reason: "no FUB person id" };
  try {
    const res = await fetchImpl(`${FUB_BASE}/v1/people/${encodeURIComponent(personId)}?fields=allFields`, {
      headers: fubHeaders(key),
    });
    if (res.status === 404) return { status: "unknown", reason: "contact not found in FUB" };
    if (!res.ok) return { status: "unknown", reason: `FUB ${res.status}` };
    const person = await res.json();
    const reason = suppressionReason(person, env);
    return reason ? { status: "suppressed", reason } : { status: "clear" };
  } catch (e) {
    return { status: "unknown", reason: String(e) };
  }
}
