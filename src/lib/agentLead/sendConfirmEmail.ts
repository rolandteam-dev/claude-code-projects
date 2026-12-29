/**
 * Sends the agent-page confirmation through Resend. Uses the same API key and
 * verified domain as the rest of the mail (RESEND_API_KEY + the mailbox in
 * HOMEOWNER_FROM_EMAIL, defaulting to the therolandteam.com sender).
 *
 * Never throws. A missing key, a rate skip, or a Resend error comes back as
 * { sent: false } so the form can still tell the visitor it worked.
 */
import { Resend } from "resend";
import { homeownerFrom } from "@/lib/homeowners/brand";
import { resendEmailKindTags } from "@/lib/email/clickKind";
import {
  agentLeadConfirmHtml,
  agentLeadConfirmSubject,
  agentLeadConfirmText,
  agentLeadEnvelope,
  claimConfirmationSlot,
  mailboxFromHeader,
  plainLine,
} from "./confirmEmail";

function errMsg(e: unknown): string {
  if (!e) return "unknown error";
  if (typeof e === "string") return e;
  const message = (e as { message?: unknown }).message;
  if (typeof message === "string" && message) return message;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

export async function sendAgentLeadConfirmation(input: {
  to: string;
  leadFirst: string;
  agent: { name: string; email: string };
}): Promise<{ sent: boolean; reason?: string }> {
  const to = input.to.trim().toLowerCase();
  if (!to) return { sent: false, reason: "missing email" };

  const key = process.env.RESEND_API_KEY;
  if (!key) return { sent: false, reason: "email not configured" };
  if (!claimConfirmationSlot(to)) return { sent: false, reason: "recently sent" };

  const leadFirst = plainLine(input.leadFirst);
  const agentName = plainLine(input.agent.name);
  const agentEmail = input.agent.email.trim().toLowerCase();
  const verifiedFrom = homeownerFrom();
  const envelope = agentLeadEnvelope({ name: agentName, email: agentEmail }, verifiedFrom);
  const subject = agentLeadConfirmSubject(leadFirst);
  const text = agentLeadConfirmText(leadFirst, agentName, agentEmail);
  const html = agentLeadConfirmHtml(leadFirst, agentName, agentEmail);

  const resend = new Resend(key);
  const first = await deliver(resend, { from: envelope.from, to, replyTo: envelope.replyTo, subject, text, html });
  if (first.sent) return first;

  // Domain check said the agent's mailbox was fine, but Resend refused that
  // From. One retry from the verified team mailbox, still under the agent's name.
  const teamMailbox = mailboxFromHeader(verifiedFrom);
  const usedAgentMailbox = envelope.from.endsWith(`<${envelope.replyTo}>`);
  if (usedAgentMailbox && teamMailbox && teamMailbox !== envelope.replyTo && fromWasRejected(first.reason)) {
    return deliver(resend, {
      from: `${agentName} <${teamMailbox}>`,
      to,
      replyTo: envelope.replyTo,
      subject,
      text,
      html,
    });
  }
  return first;
}

function fromWasRejected(reason: string | undefined): boolean {
  if (!reason) return false;
  return /from|sender|domain|verif/i.test(reason);
}

async function deliver(
  resend: Resend,
  message: { from: string; to: string; replyTo: string; subject: string; text: string; html: string },
): Promise<{ sent: boolean; reason?: string }> {
  try {
    const { error } = await resend.emails.send({ ...message, tags: resendEmailKindTags("agent-lead-confirm") });
    if (error) return { sent: false, reason: errMsg(error) };
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: errMsg(e) };
  }
}
