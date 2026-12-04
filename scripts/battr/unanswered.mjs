/**
 * "They contacted you and nobody has called them back" — confirmed person by person.
 *
 * The bulk data carries calls only: Follow Up Boss serves neither texts nor emails in
 * bulk. So a lead whose last call was inbound read as "waiting on a call back" even when
 * the agent had since texted or emailed them by hand — Eric Graham, 24 Nov 2026, emailed
 * two leads and was told again, two nights running, that nobody had
 * called them back. Before a lead is listed, its texts and emails are read and folded into
 * the touch index (calls, agent texts and MANUAL emails only — automated email and Grokbot automated texts never count).
 *
 * Report only: nothing here nudges or sweeps. A lead whose history cannot be read, or that
 * is past the night's lookup ceiling, stays listed — the safe direction for a to-do list.
 */
import { foldTouches, findUnansweredInbound } from "./classify.mjs";
import { foldEmailTouches } from "./communication.mjs";

export async function confirmUnansweredInbound(
  results,
  { fub, touchIndex, sinceIso, days, now = Date.now(), maxLookups = 300, paceMs = 0, log = () => {}, textRules } = {}
) {
  const firstPass = findUnansweredInbound(results, days, now);
  const toCheck = firstPass.slice(0, Math.max(0, maxLookups));
  const failed = new Map();
  let checked = 0;

  for (const lead of toCheck) {
    try {
      const [texts, emails] = await Promise.all([fub.textsForPerson(lead.id, sinceIso), fub.emailsForPerson(lead.id, sinceIso)]);
      foldTouches(touchIndex, texts.map((t) => ({ ...t, personId: t.personId ?? lead.id })), "text", { textRules });
      foldEmailTouches(touchIndex, emails, { personId: lead.id });
      checked++;
    } catch (err) {
      failed.set(lead.id, err.message);
    }
    if (paceMs) await new Promise((resolve) => setTimeout(resolve, paceMs));
  }

  // Folding moves the index entry forward; point each lead's touch record at it.
  const refreshed = results.map((r) =>
    touchIndex.has(r.id) && r.contact ? { ...r, contact: { ...r.contact, _touch: touchIndex.get(r.id) } } : r
  );
  const unanswered = findUnansweredInbound(refreshed, days, now);
  if (firstPass.length) {
    log(
      `  call-back check: ${firstPass.length} looked unanswered on calls alone; ${checked} checked for texts and emails, ` +
        `${firstPass.length - unanswered.length} cleared, ${failed.size} could not be read` +
        (firstPass.length > toCheck.length ? `, ${firstPass.length - toCheck.length} over the lookup ceiling (left listed)` : "")
    );
  }
  return { unanswered, before: firstPass.length, checked, cleared: firstPass.length - unanswered.length, failed, overCeiling: firstPass.length - toCheck.length };
}
