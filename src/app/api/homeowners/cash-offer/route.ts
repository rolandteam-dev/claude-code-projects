import { NextResponse } from "next/server";
import { sendFubLead } from "@/lib/fub";
import { ingestHomeowner } from "@/lib/homeowners/ingest";
import { sendCashOfferEmail } from "@/lib/homeowners/email";
import { cashOfferAlertLead, notifyAssignedAgent } from "@/lib/homeowners/agentAlert";
import { notifyGrokbot } from "@/lib/grokbot";
import { recordHomeownerIntent } from "@/lib/homeowners/intentLog";

export const runtime = "nodejs";

/**
 * Cash Offer request intake. Three things happen, each best-effort and
 * independently env-gated so one missing key never breaks the others:
 *   1. Drop a tagged seller lead into Follow Up Boss.
 *   2. Track the homeowner (creates their value dashboard for ongoing nurture).
 *   3. Send an acknowledgement email with next steps.
 *   4. Email the agent (pond leads rotate). A failed alert never fails the request.
 * Returns ok as long as the request was well-formed; the UI shows a thank-you.
 */
type Input = {
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
  address?: string;
  city?: string;
  state?: string;
  zip?: string;
  timeframe?: string;
  condition?: string;
  emailConsent?: boolean;
  callTextConsent?: boolean;
};

export async function POST(req: Request) {
  let d: Input;
  try {
    d = (await req.json()) as Input;
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid request" }, { status: 400 });
  }
  if (!d.address || (!d.email && !d.phone)) {
    return NextResponse.json({ ok: false, error: "An address and an email or phone are required." }, { status: 400 });
  }

  const fullAddress = [d.address, d.city, d.state, d.zip].filter(Boolean).join(", ");
  const detail = [
    "Cash offer request from the website.",
    d.timeframe ? `Timeframe: ${d.timeframe}` : "",
    d.condition ? `Condition: ${d.condition}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  // 1. CRM lead
  const crm = await sendFubLead({
    firstName: d.firstName,
    lastName: d.lastName,
    email: d.email,
    phone: d.phone,
    address: d.address,
    city: d.city,
    state: d.state,
    zip: d.zip,
    type: "Seller Inquiry",
    source: "Cash Offer Request",
    tags: [
      "Seller Lead",
      "Cash Offer",
      ...(d.emailConsent ? ["Email Opt-In"] : []),
      ...(d.callTextConsent ? ["Call/Text OK"] : []),
    ],
    message: detail,
  });

  // 2. Track the homeowner (best-effort; needs an email to create a dashboard)
  let trackedToken: string | undefined;
  if (d.email) {
    try {
      const tracked = await ingestHomeowner({
        firstName: d.firstName,
        lastName: d.lastName,
        email: d.email,
        phone: d.phone,
        address: d.address,
        city: d.city,
        state: d.state,
        zip: d.zip,
        source: "cash-offer",
        emailConsent: d.emailConsent,
        callTextConsent: d.callTextConsent,
      });
      trackedToken = tracked.token;
    } catch {
      // non-fatal
    }
    // 3. Acknowledgement email
    await sendCashOfferEmail({ email: d.email, firstName: d.firstName, address: fullAddress });
  }

  // 4. Agent alert. After the CRM write so an email/phone lookup can see the
  // new person. Missing person keeps the non-pond fallback inside notify.
  try {
    await notifyAssignedAgent(cashOfferAlertLead(d), { force: true, signal: "Cash Offer Request" });
  } catch {
    // never fail the request on the alert
  }

  await notifyGrokbot({
    event: "cash_offer_form",
    fubPersonId: crm.personId,
    phone: crm.personId ? undefined : d.phone,
    sourceId: new Date().toISOString().slice(0, 10),
  });

  await recordHomeownerIntent({
    action: "cash_offer",
    channel: "form",
    token: trackedToken,
    email: d.email,
    phone: d.phone,
    fubPersonId: crm.personId,
    firstName: d.firstName,
    lastName: d.lastName,
    address: d.address,
    city: d.city,
    state: d.state,
    zip: d.zip,
  });

  return NextResponse.json({ ok: true });
}
