import { NextResponse } from "next/server";
import { sendFubLead } from "@/lib/fub";
import { sendBoulderEmail, sendBurnedEmail, sendVegasVsPhoenixEmail, sendSellerChecklistEmail, sendNewConstructionEmail, sendGatedEmail, sendGuideEmail, sendInvestorEmail, sendSummerlinEmail } from "@/lib/guides/email";
import { sourceForChannel } from "@/content/relocationGuides";
import { GATED_TAG } from "@/content/gatedGuide";
import { INVESTOR_TAG } from "@/content/investorGuide";
import { BOULDER_TAG } from "@/content/boulderCityGuide";
import { NEW_CONSTRUCTION_TAG } from "@/content/newConstructionGuide";
import { BURNED_TAG } from "@/content/burnedGuide";
import { VEGAS_VS_PHOENIX_TAG } from "@/content/vegasVsPhoenixGuide";
import { SELLER_CHECKLIST_TAG } from "@/content/sellerChecklistGuide";
import { SUMMERLIN_TAG } from "@/content/summerlinGuide";

export const runtime = "nodejs";

/**
 * Guide request intake (guide.therolandteam.com). Two things happen, each
 * best-effort and independently env-gated so one missing key never blocks
 * the guides:
 *   1. Drop the lead into Follow Up Boss with the CHANNEL as its Source
 *      (YouTube unless the link carried ?s=), a "Relocation Guide" tag, and a
 *      note saying which video or campaign the link came from.
 *   2. Email the guide links so they can be found again later.
 * Returns ok as long as the request was well-formed; the page then opens both
 * guides. A CRM or email failure is reported in the response, never to the
 * visitor.
 */
type Input = {
  name?: string; // full name from the form's single Name field
  firstName?: string; // still accepted (older clients, direct API use)
  lastName?: string;
  email?: string;
  phone?: string;
  consent?: boolean;
  company?: string; // honeypot
  channel?: string; // ?s=
  video?: string; // ?v=  YouTube video id
  ref?: string; // ?ref=
  page?: string; // full URL the form was on
  guide?: string; // which offer: "summerlin", "gated", "investor", "boulder", "newconstruction", "burned", "vegasvsphoenix" or "sellerchecklist"; anything else is the relocation guides
};

const clean = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const VIDEO_ID = /^[A-Za-z0-9_-]{6,20}$/;

export async function POST(req: Request) {
  let d: Input;
  try {
    d = (await req.json()) as Input;
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid request" }, { status: 400 });
  }

  // Bots fill the hidden field; people never see it. Pretend it worked.
  if (clean(d.company, 200)) return NextResponse.json({ ok: true, crm: false, email: false });

  // One "Name" field on the form: first word is the first name, the rest is
  // the last name ("Mary Ann Smith" -> Mary / Ann Smith; "Sarah" -> Sarah / "").
  // Explicit firstName/lastName win when a caller sends them.
  let firstName = clean(d.firstName, 80);
  let lastName = clean(d.lastName, 80);
  if (!firstName) {
    const words = clean(d.name, 160).split(/\s+/).filter(Boolean);
    firstName = words[0] ?? "";
    lastName = lastName || words.slice(1).join(" ");
  }
  const email = clean(d.email, 200).toLowerCase();
  const phone = clean(d.phone, 40);
  if (!firstName) return NextResponse.json({ ok: false, error: "A name is required." }, { status: 400 });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json({ ok: false, error: "A valid email is required." }, { status: 400 });
  }
  if (d.consent !== true) {
    return NextResponse.json({ ok: false, error: "Consent is required." }, { status: 400 });
  }

  const source = sourceForChannel(clean(d.channel, 40));
  const video = clean(d.video, 20);
  const ref = clean(d.ref, 120);
  const page = clean(d.page, 300);

  const offer = clean(d.guide, 30).toLowerCase();
  const summerlin = offer === "summerlin";
  const gated = offer === "gated";
  const investor = offer === "investor";
  const boulder = offer === "boulder";
  const newConstruction = offer === "newconstruction";
  const burned = offer === "burned";
  const vegasVsPhoenix = offer === "vegasvsphoenix";
  const sellerChecklist = offer === "sellerchecklist";

  const note = [
    summerlin
      ? "Requested the free Summerlin buyer field guide (Summerlin, honestly)."
      : gated
        ? "Requested the free gated communities buyer field guide (Behind the gate)."
        : investor
          ? "Requested the free investor field guide (Rent it right)."
          : boulder
            ? "Requested the free Boulder City buyer field guide (The Boulder City trade)."
            : newConstruction
              ? "Requested the free New Construction vs Resale buyer field guide."
              : burned
                ? "Requested the free Don't Get Burned move guide."
                : vegasVsPhoenix
                  ? "Requested the free Vegas or Phoenix side by side guide (Las Vegas vs Phoenix video)."
                  : sellerChecklist
                    ? "Requested the free seller checklist (Before You List: The Seller Prep Checklist, 9 things to get rid of before you sell video)."
                  : "Requested the free relocation guides (Las Vegas Relocation Starter Kit + The Locals' Las Vegas).",
    `Channel: ${source}`,
    video && VIDEO_ID.test(video) ? `From video: https://youtu.be/${video}` : "",
    ref ? `Ref: ${ref}` : "",
    page ? `Page: ${page}` : "",
    phone ? "" : "No phone given.",
  ]
    .filter(Boolean)
    .join("\n");

  const crm = await sendFubLead({
    firstName,
    lastName: lastName || undefined,
    email,
    phone: phone || undefined,
    type: "Registration",
    source,
    tags: [summerlin ? SUMMERLIN_TAG : gated ? GATED_TAG : investor ? INVESTOR_TAG : boulder ? BOULDER_TAG : newConstruction ? NEW_CONSTRUCTION_TAG : burned ? BURNED_TAG : vegasVsPhoenix ? VEGAS_VS_PHOENIX_TAG : sellerChecklist ? SELLER_CHECKLIST_TAG : "Relocation Guide", source],
    message: note,
  });

  const mail = summerlin
    ? await sendSummerlinEmail({ email, firstName })
    : gated
      ? await sendGatedEmail({ email, firstName })
      : investor
        ? await sendInvestorEmail({ email, firstName })
        : boulder
          ? await sendBoulderEmail({ email, firstName })
          : newConstruction
            ? await sendNewConstructionEmail({ email, firstName })
            : burned
              ? await sendBurnedEmail({ email, firstName })
              : vegasVsPhoenix
                ? await sendVegasVsPhoenixEmail({ email, firstName })
                : sellerChecklist
                  ? await sendSellerChecklistEmail({ email, firstName })
                : await sendGuideEmail({ email, firstName });

  return NextResponse.json({
    ok: true,
    crm: crm.sent,
    email: mail.sent,
    ...(crm.sent ? {} : { crmReason: crm.reason }),
    ...(mail.sent ? {} : { emailReason: mail.reason }),
  });
}
