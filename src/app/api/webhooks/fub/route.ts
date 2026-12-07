import { NextResponse } from "next/server";
import { homeownerStore, type Homeowner } from "@/lib/homeowners/store";
import { FUB_BASE, fubHeaders, personToHomeowner } from "@/lib/homeowners/fubMap";
import { isSellerCandidate, maxPerRun, maybeSendSellerReport } from "@/lib/homeowners/sellerAuto";
import { checkFubSignature, decideFubAuth } from "@/lib/fub/webhookAuth";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Real-time Follow Up Boss webhook. FUB calls this the moment a contact is
 * created or updated; if that contact has a home address + email we add/refresh
 * them in the homeowner store immediately (no waiting for the weekly import).
 * Valuation stays lazy — it happens the first time the dashboard is opened — so
 * this handler only needs to be fast and idempotent.
 *
 * FUB webhook payloads carry the changed record ids in `resourceIds` (and a
 * `uri`), not the records themselves, so we fetch each id back from the People
 * API and map it the same way the bulk importer does.
 *
 * Security (two layers):
 *  - Shared secret: the registered URL carries ?secret= (or an Authorization:
 *    Bearer header) matched against FUB_WEBHOOK_SECRET (or CRON_SECRET). Without a
 *    configured secret this check can't pass, so the endpoint is never anonymous.
 *  - FUB-Signature (HMAC of the body with the X-System-Key): see lib/fub/webhookAuth.
 *    Default mode keeps the shared secret as the gate and merely OBSERVES the
 *    signature (reported as signatureValid) — so enabling it can't break live
 *    deliveries while the exact signing format is confirmed. Set
 *    FUB_WEBHOOK_REQUIRE_SIGNATURE=true to ENFORCE it (fail closed on a missing or
 *    invalid signature). See docs/fub-webhook-hardening.md.
 */
function sharedSecretOk(req: Request): boolean {
  const secret = process.env.FUB_WEBHOOK_SECRET || process.env.CRON_SECRET;
  if (!secret) return false;
  const params = new URL(req.url).searchParams;
  if (params.get("secret") === secret) return true;
  // Some setups prefer a Bearer token instead of a query param.
  if (req.headers.get("authorization") === `Bearer ${secret}`) return true;
  return false;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function extractIds(payload: any): string[] {
  const ids = new Set<string>();
  const push = (v: any) => {
    if (v === null || v === undefined) return;
    const s = String(v).trim();
    if (s) ids.add(s);
  };
  if (Array.isArray(payload?.resourceIds)) payload.resourceIds.forEach(push);
  if (Array.isArray(payload?.resources)) payload.resources.forEach((r: any) => push(r?.id));
  push(payload?.resourceId);
  // Fall back to parsing ids out of the provided uri (e.g. /v1/people/123,456).
  const uri: string = typeof payload?.uri === "string" ? payload.uri : "";
  const m = uri.match(/\/people\/([0-9,]+)/);
  if (m) m[1].split(",").forEach(push);
  return [...ids];
}
/* eslint-enable @typescript-eslint/no-explicit-any */

async function handle(req: Request) {
  // Read the raw body ONCE — the HMAC must be computed over the exact bytes FUB
  // signed, so we can't re-serialize it via req.json() first.
  const rawBody = await req.text();
  const requireSignature = process.env.FUB_WEBHOOK_REQUIRE_SIGNATURE === "true";
  const signature = checkFubSignature(rawBody, req.headers.get("fub-signature"), process.env.FUB_X_SYSTEM_KEY);
  const auth = decideFubAuth({ requireSignature, sharedSecretOk: sharedSecretOk(req), signature });
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.reason ?? "unauthorized" }, { status: 401 });
  }
  const authInfo = {
    via: auth.via,
    signaturePresent: signature.present,
    signatureValid: signature.valid,
    signatureConstruction: signature.construction,
  };
  // Observe mode: a present-but-invalid signature is let through (the shared secret
  // authorized it) but logged, so the real signing format can be confirmed from a
  // live delivery before switching to enforce mode.
  if (signature.present && !signature.valid && !requireSignature) {
    console.warn("[fub-webhook] FUB-Signature present but did not match (observe mode; not enforced)");
  }

  const key = process.env.FUB_API_KEY;
  if (!key) {
    // 200 so FUB doesn't retry forever while the CRM key is being provisioned.
    return NextResponse.json({ ok: true, note: "FUB_API_KEY not set; ignored", auth: authInfo });
  }

  let payload: unknown = null;
  try {
    payload = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    payload = null;
  }
  const ids = extractIds(payload).slice(0, 100); // bound bursts
  if (ids.length === 0) {
    return NextResponse.json({ ok: true, processed: 0, added: 0, auth: authInfo });
  }

  const headers = fubHeaders(key);
  const store = homeownerStore();
  const batch: Homeowner[] = [];
  let missing = 0;
  // An agent adding a tag is explicit intent, so it ignores the new-lead window.
  const manual = (payload as { event?: string } | null)?.event === "peopleTagsCreated";
  const sellerResults: unknown[] = [];
  let sellerSends = 0;

  for (const id of ids) {
    try {
      const res = await fetch(`${FUB_BASE}/v1/people/${encodeURIComponent(id)}?fields=allFields`, {
        headers,
      });
      if (!res.ok) {
        missing++;
        continue;
      }
      const person = await res.json();
      const record = personToHomeowner(person);
      if (record) batch.push(record);
      else missing++;
      // Seller tag + address → send the home report (never fails the webhook).
      if (sellerSends < maxPerRun() && isSellerCandidate(person, manual)) {
        try {
          const r = await maybeSendSellerReport(person, { manual });
          sellerResults.push(r);
          if (r.status === "sent") sellerSends++;
        } catch {
          // ignore
        }
      }
    } catch {
      missing++;
    }
  }

  if (batch.length) await store.upsertContacts(batch);

  return NextResponse.json({
    ok: true,
    processed: ids.length,
    added: batch.length,
    skipped: missing,
    sellerReports: sellerResults,
    auth: authInfo,
  });
}

export async function POST(req: Request) {
  return handle(req);
}
// FUB "verifies" a webhook URL with a GET when you register it — answer 200. The
// verification GET carries no signed body, so it stays on the shared-secret check
// (keep FUB_WEBHOOK_SECRET set even when POST enforcement is on).
export async function GET(req: Request) {
  if (!sharedSecretOk(req)) return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  return NextResponse.json({ ok: true, ready: true });
}
