import { NextResponse } from "next/server";
import { sendFubLead } from "@/lib/fub";
import { agentPageSource, getAgentPage } from "@/content/agentPages";
import { shouldSendAgentLeadConfirmation } from "@/lib/agentLead/confirmEmail";
import { sendAgentLeadConfirmation } from "@/lib/agentLead/sendConfirmEmail";

export const runtime = "nodejs";

/**
 * Lead intake for the personal agent pages on therolandteam.com. The form is
 * embedded from /agent-form/<slug>; the slug decides who owns the lead. The
 * person is created in Follow Up Boss already assigned to that agent (even if
 * the agent's lead distribution is paused), with Source "SOI" and an
 * "Agent Page - <name>" tag. No automation or nurture tags are added: what
 * happens next is the agent's call.
 */
type Input = {
  slug?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
  message?: string;
  company?: string; // honeypot
  page?: string; // URL the form was on
};

const clean = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

export async function POST(req: Request) {
  let d: Input;
  try {
    d = (await req.json()) as Input;
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid request" }, { status: 400 });
  }

  // Bots fill the hidden field; people never see it. Pretend it worked.
  // No CRM write and no confirmation email.
  const honeypotFilled = Boolean(clean(d.company, 200));
  if (honeypotFilled) return NextResponse.json({ ok: true });

  const agent = getAgentPage(clean(d.slug, 60));
  if (!agent) return NextResponse.json({ ok: false, error: "Unknown agent page." }, { status: 404 });

  const firstName = clean(d.firstName, 80);
  const lastName = clean(d.lastName, 80);
  const email = clean(d.email, 200).toLowerCase();
  const phone = clean(d.phone, 40);
  const message = clean(d.message, 2000);
  const page = clean(d.page, 300);

  if (!firstName) return NextResponse.json({ ok: false, error: "Please add your first name." }, { status: 400 });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json({ ok: false, error: "That email does not look right." }, { status: 400 });
  }
  if (phone && phone.replace(/\D/g, "").length < 10) {
    return NextResponse.json({ ok: false, error: "That phone number does not look right." }, { status: 400 });
  }

  const note = [
    `Submitted ${agent.name}'s personal contact form.`,
    message ? `Message: ${message}` : "",
    page ? `Page: ${page}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const crm = await sendFubLead({
    firstName,
    lastName: lastName || undefined,
    email,
    phone: phone || undefined,
    type: "Inquiry",
    source: agentPageSource,
    tags: ["Agent Page", `Agent Page - ${agent.name}`],
    message: note,
    assignedUserId: agent.fubUserId,
  });

  // The visitor only needs to know we got it; a CRM problem is for us to see.
  if (!crm.sent) {
    console.error("agent-lead: FUB send failed", { slug: agent.slug, reason: crm.reason });
    return NextResponse.json({ ok: false, error: "Something went wrong on our end. Please call us instead." }, { status: 502 });
  }

  // Mail is a courtesy. A Resend problem must not turn a saved lead into an error.
  if (shouldSendAgentLeadConfirmation({ fubSent: crm.sent, email, honeypotFilled })) {
    try {
      const mail = await sendAgentLeadConfirmation({
        to: email,
        leadFirst: firstName,
        agent,
      });
      if (!mail.sent) {
        console.error("agent-lead: confirmation email not sent", { slug: agent.slug, reason: mail.reason });
      }
    } catch (e) {
      console.error("agent-lead: confirmation email failed", {
        slug: agent.slug,
        reason: e instanceof Error ? e.message : String(e),
      });
    }
  }

  return NextResponse.json({ ok: true });
}
