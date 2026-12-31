import { sendHomeownerActivity } from "@/lib/homeowners/fubActivity";
import { isLikelyScannerClick } from "@/lib/homeowners/scannerWindow";
import { homeownerStore } from "@/lib/homeowners/store";
import { emailClickSpec, emailKindFromClick, isNavigationEmailClick } from "./clickKind";

/** Post a Resend content click to Follow Up Boss, labeled by the email that was sent. */
export async function forwardEmailClick(input: {
  email: string;
  subject?: string;
  link?: string;
  tags?: unknown;
  now?: Date;
}): Promise<{ sent: boolean; reason?: string }> {
  const link = (input.link ?? "").trim();
  if (link && isNavigationEmailClick(link)) return { sent: false, reason: "navigation click" };
  const kind = emailKindFromClick({ tags: input.tags, link });
  const spec = emailClickSpec(kind);
  if (spec.skip) return { sent: false, reason: "internal email" };
  if (!kind || kind === "home-value") {
    try {
      const store = homeownerStore();
      const ident = await store.matchHomeowner({ email: input.email });
      const homeowner = ident ? await store.getByToken(ident.token) : null;
      if (homeowner && isLikelyScannerClick(homeowner.lastEmailedAt, input.now ?? new Date())) {
        return { sent: false, reason: "likely scanner" };
      }
    } catch {
      // A store miss must not drop a real click; FUB logging still runs.
    }
  }
  const detail = [input.subject ? `Email: ${input.subject}` : "", link ? `Clicked: ${link}` : ""]
    .filter(Boolean)
    .join("\n");
  return sendHomeownerActivity("email-click", { email: input.email }, detail || undefined, { emailKind: kind });
}
