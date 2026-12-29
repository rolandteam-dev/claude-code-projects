import { sendHomeownerActivity } from "@/lib/homeowners/fubActivity";
import { emailClickSpec, emailKindFromClick, isNavigationEmailClick } from "./clickKind";

/** Post a Resend content click to Follow Up Boss, labeled by the email that was sent. */
export async function forwardEmailClick(input: {
  email: string;
  subject?: string;
  link?: string;
  tags?: unknown;
}): Promise<{ sent: boolean; reason?: string }> {
  const link = (input.link ?? "").trim();
  if (link && isNavigationEmailClick(link)) return { sent: false, reason: "navigation click" };
  const kind = emailKindFromClick({ tags: input.tags, link });
  const spec = emailClickSpec(kind);
  if (spec.skip) return { sent: false, reason: "internal email" };
  const detail = [input.subject ? `Email: ${input.subject}` : "", link ? `Clicked: ${link}` : ""]
    .filter(Boolean)
    .join("\n");
  return sendHomeownerActivity("email-click", { email: input.email }, detail || undefined, { emailKind: kind });
}
