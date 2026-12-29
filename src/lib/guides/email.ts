/**
 * "Here are your guides" email, sent the moment someone requests them from
 * guide.therolandteam.com. The thank-you screen already opens both guides;
 * this is the copy people find again later on their phone.
 *
 * Sends through Resend from the same address as the homeowner mail. It is a
 * requested, transactional message, so it is ON whenever Resend is configured;
 * set GUIDE_EMAIL_ENABLED="false" to switch it off without a deploy.
 */
import { Resend } from "resend";
import { combinedGuidePdfUrl, guideContact, relocationGuides } from "@/content/relocationGuides";
import { gatedGuide } from "@/content/gatedGuide";
import { investorGuide } from "@/content/investorGuide";
import { boulderGuide } from "@/content/boulderCityGuide";
import { newConstructionGuide } from "@/content/newConstructionGuide";
import { burnedGuide } from "@/content/burnedGuide";
import { vegasVsPhoenixGuide } from "@/content/vegasVsPhoenixGuide";
import { sellerPrepGuide } from "@/content/sellerPrepGuide";
import { summerlinGuide } from "@/content/summerlinGuide";
import { homeownerFrom, listUnsubscribeMailtoHeaders } from "@/lib/homeowners/brand";
import { guideEmailKind, guideOfferBySlug, relocationGuideOffer } from "@/content/guideOffers";
import { resendEmailKindTags } from "@/lib/email/clickKind";

function catalogSend(slug: string) {
  const offer = guideOfferBySlug(slug);
  if (!offer) throw new Error(`Guide "${slug}" is missing from src/content/guideOffers.ts`);
  return {
    subject: offer.emailSubject,
    tags: resendEmailKindTags(guideEmailKind(offer.slug)),
  };
}

function enabled(): boolean {
  return process.env.GUIDE_EMAIL_ENABLED !== "false";
}

function errMsg(e: unknown): string {
  if (!e) return "unknown error";
  if (typeof e === "string") return e;
  const m = (e as { message?: unknown })?.message;
  if (typeof m === "string" && m) return m;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function guideEmailHtml(firstName?: string): string {
  const name = firstName ? escapeHtml(firstName) : "";
  const cards = relocationGuides
    .map(
      (g) => `
      <div style="border:1px solid #e6e2da;border-radius:14px;padding:20px 22px;margin:0 0 14px;">
        <div style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#7d6533;font-weight:700;">${g.part}</div>
        <div style="font-size:20px;font-weight:600;margin:6px 0 4px;color:#14161b;">${escapeHtml(g.title)}</div>
        <div style="font-size:14px;color:#596170;line-height:1.5;margin:0 0 14px;">${escapeHtml(g.blurb)}</div>
        <a href="${g.readUrl}" style="display:inline-block;background:#14161b;color:#ffffff;text-decoration:none;padding:11px 18px;border-radius:999px;font-weight:600;font-size:14px;margin:0 8px 8px 0;">Read online</a>
        <a href="${g.pdfUrl}" style="display:inline-block;border:1px solid #14161b;color:#14161b;text-decoration:none;padding:10px 18px;border-radius:999px;font-weight:600;font-size:14px;margin:0 0 8px;">Download PDF</a>
      </div>`,
    )
    .join("");

  return `
  <div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#14161b;">
    <div style="padding:22px 0 16px;text-align:center;font-size:12px;letter-spacing:3px;text-transform:uppercase;color:#7d6533;font-weight:700;">
      The Roland Team
    </div>
    <div style="background:#ffffff;border:1px solid #e6e2da;border-radius:16px;padding:28px;">
      <p style="margin:0 0 6px;font-size:22px;font-weight:600;">Your Las Vegas guides${name ? `, ${name}` : ""}</p>
      <p style="margin:0 0 20px;font-size:15px;color:#3a3f47;line-height:1.55;">
        Both guides are below, to read online or keep as a PDF. Part one is what the move actually costs and the deadlines that catch people. Part two is the city you'll live in once the boxes are unpacked, with zero Strip recommendations.
      </p>
      ${cards}
      <p style="margin:6px 0 0;font-size:13px;color:#596170;">
        Prefer one file? <a href="${combinedGuidePdfUrl}" style="color:#7d6533;">Download both guides as a single PDF</a>.
      </p>
      <p style="margin:22px 0 0;font-size:15px;color:#3a3f47;line-height:1.55;">
        If you want a second opinion on a neighborhood, call or text
        <a href="${guideContact.phoneHref}" style="color:#7d6533;">${guideContact.phoneDisplay}</a>.
        We answer.
      </p>
      <p style="margin:14px 0 0;font-size:15px;color:#3a3f47;">Mike Roland<br/><span style="color:#596170;font-size:13px;">The Roland Team with LPT Realty</span></p>
    </div>
    <div style="padding:16px 8px;text-align:center;font-size:11px;color:#8a8f99;line-height:1.6;">
      ${guideContact.legalName} · ${guideContact.address}<br/>
      You asked for these guides at ${guideContact.origin.replace(/^https?:\/\//, "")}. Equal Housing Opportunity.
    </div>
  </div>`;
}

export function guideEmailText(firstName?: string): string {
  const name = firstName ? ` ${firstName}` : "";
  const cards = relocationGuides
    .map((g) => `${g.part} — ${g.title}\n  ${g.blurb}\n  Read online: ${g.readUrl}\n  Download PDF: ${g.pdfUrl}`)
    .join("\n\n");
  return [
    `Your Las Vegas guides${name}`,
    "",
    "Both guides are below, to read online or keep as a PDF. Part one is what the move actually costs and the deadlines that catch people. Part two is the city you'll live in once the boxes are unpacked.",
    "",
    cards,
    "",
    `Prefer one file? Download both guides as a single PDF: ${combinedGuidePdfUrl}`,
    "",
    `If you want a second opinion on a neighborhood, call or text ${guideContact.phoneDisplay}. We answer.`,
    "",
    "Mike Roland",
    "The Roland Team with LPT Realty",
    "",
    `${guideContact.legalName} · ${guideContact.address}`,
    `You asked for these guides at ${guideContact.origin.replace(/^https?:\/\//, "")}. Equal Housing Opportunity.`,
  ].join("\n");
}

export async function sendGuideEmail(to: {
  email: string;
  firstName?: string;
}): Promise<{ sent: boolean; reason?: string }> {
  if (!enabled()) return { sent: false, reason: "disabled (GUIDE_EMAIL_ENABLED is \"false\")" };
  const key = process.env.RESEND_API_KEY;
  const from = homeownerFrom();
  if (!key) return { sent: false, reason: "email not configured" };
  if (!to.email) return { sent: false, reason: "missing email" };
  try {
    const resend = new Resend(key);
    const catalog = catalogSend(relocationGuideOffer.slug);
    const { error } = await resend.emails.send({
      from,
      to: to.email,
      subject: catalog.subject,
      html: guideEmailHtml(to.firstName),
      text: guideEmailText(to.firstName),
      replyTo: guideContact.email,
      headers: listUnsubscribeMailtoHeaders(),
      tags: catalog.tags,
    });
    if (error) return { sent: false, reason: errMsg(error) };
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: errMsg(e) };
  }
}

/** The Summerlin guide email: same shell and sender as the relocation email, one guide. */
export function summerlinEmailHtml(firstName?: string): string {
  const name = firstName ? escapeHtml(firstName) : "";
  return `
  <div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#14161b;">
    <div style="padding:22px 0 16px;text-align:center;font-size:12px;letter-spacing:3px;text-transform:uppercase;color:#7d6533;font-weight:700;">
      The Roland Team
    </div>
    <div style="background:#ffffff;border:1px solid #e6e2da;border-radius:16px;padding:28px;">
      <p style="margin:0 0 6px;font-size:22px;font-weight:600;">Your Summerlin guide${name ? `, ${name}` : ""}</p>
      <p style="margin:0 0 20px;font-size:15px;color:#3a3f47;line-height:1.55;">
        Here it is. It covers the villages, the real monthly costs, and the stuff nobody puts on the listing. Keep it on your phone and take the checklist on every tour.
      </p>
      <div style="border:1px solid #e6e2da;border-radius:14px;padding:20px 22px;margin:0 0 14px;">
        <div style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#7d6533;font-weight:700;">${summerlinGuide.part}</div>
        <div style="font-size:20px;font-weight:600;margin:6px 0 4px;color:#14161b;">${escapeHtml(summerlinGuide.title)}</div>
        <div style="font-size:14px;color:#596170;line-height:1.5;margin:0 0 14px;">${escapeHtml(summerlinGuide.blurb)}</div>
        <a href="${summerlinGuide.pdfUrl}" style="display:inline-block;background:#14161b;color:#ffffff;text-decoration:none;padding:11px 18px;border-radius:999px;font-weight:600;font-size:14px;">Download the PDF</a>
      </div>
      <p style="margin:22px 0 0;font-size:15px;color:#3a3f47;line-height:1.55;">
        Want a second opinion on a village or a specific home? Call or text
        <a href="${guideContact.phoneHref}" style="color:#7d6533;">${guideContact.phoneDisplay}</a>.
        We answer.
      </p>
      <p style="margin:14px 0 0;font-size:15px;color:#3a3f47;">Mike Roland<br/><span style="color:#596170;font-size:13px;">The Roland Team with LPT Realty</span></p>
    </div>
    <div style="padding:16px 8px;text-align:center;font-size:11px;color:#8a8f99;line-height:1.6;">
      ${guideContact.legalName} · ${guideContact.address}<br/>
      You asked for this guide at ${guideContact.origin.replace(/^https?:\/\//, "")}/summerlin. Equal Housing Opportunity.
    </div>
  </div>`;
}

export function summerlinEmailText(firstName?: string): string {
  const name = firstName ? ` ${firstName}` : "";
  return [
    `Your Summerlin guide${name}`,
    "",
    "Here it is. It covers the villages, the real monthly costs, and the stuff nobody puts on the listing. Keep it on your phone and take the checklist on every tour.",
    "",
    `${summerlinGuide.title} (${summerlinGuide.part})`,
    summerlinGuide.blurb,
    `Download the PDF: ${summerlinGuide.pdfUrl}`,
    "",
    `Want a second opinion on a village or a specific home? Call or text ${guideContact.phoneDisplay}. We answer.`,
    "",
    "Mike Roland",
    "The Roland Team with LPT Realty",
    "",
    `${guideContact.legalName} · ${guideContact.address}`,
    `You asked for this guide at ${guideContact.origin.replace(/^https?:\/\//, "")}/summerlin. Equal Housing Opportunity.`,
  ].join("\n");
}

export async function sendSummerlinEmail(to: {
  email: string;
  firstName?: string;
}): Promise<{ sent: boolean; reason?: string }> {
  if (!enabled()) return { sent: false, reason: "disabled (GUIDE_EMAIL_ENABLED is \"false\")" };
  const key = process.env.RESEND_API_KEY;
  const from = homeownerFrom();
  if (!key) return { sent: false, reason: "email not configured" };
  if (!to.email) return { sent: false, reason: "missing email" };
  try {
    const resend = new Resend(key);
    const catalog = catalogSend(summerlinGuide.slug);
    const { error } = await resend.emails.send({
      from,
      to: to.email,
      subject: catalog.subject,
      html: summerlinEmailHtml(to.firstName),
      text: summerlinEmailText(to.firstName),
      replyTo: guideContact.email,
      headers: listUnsubscribeMailtoHeaders(),
      tags: catalog.tags,
    });
    if (error) return { sent: false, reason: errMsg(error) };
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: errMsg(e) };
  }
}

/** The gated communities guide email: same shell and sender as the relocation email, one guide. */
export function gatedEmailHtml(firstName?: string): string {
  const name = firstName ? escapeHtml(firstName) : "";
  return `
  <div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#14161b;">
    <div style="padding:22px 0 16px;text-align:center;font-size:12px;letter-spacing:3px;text-transform:uppercase;color:#7d6533;font-weight:700;">
      The Roland Team
    </div>
    <div style="background:#ffffff;border:1px solid #e6e2da;border-radius:16px;padding:28px;">
      <p style="margin:0 0 6px;font-size:22px;font-weight:600;">Your gated communities guide${name ? `, ${name}` : ""}</p>
      <p style="margin:0 0 20px;font-size:15px;color:#3a3f47;line-height:1.55;">
        Here it is. It covers what each gate really is, the three layers of costs, and the questions to ask before you tour. Keep it on your phone and take the questions on every tour.
      </p>
      <div style="border:1px solid #e6e2da;border-radius:14px;padding:20px 22px;margin:0 0 14px;">
        <div style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#7d6533;font-weight:700;">${gatedGuide.part}</div>
        <div style="font-size:20px;font-weight:600;margin:6px 0 4px;color:#14161b;">${escapeHtml(gatedGuide.title)}</div>
        <div style="font-size:14px;color:#596170;line-height:1.5;margin:0 0 14px;">${escapeHtml(gatedGuide.blurb)}</div>
        <a href="${gatedGuide.pdfUrl}" style="display:inline-block;background:#14161b;color:#ffffff;text-decoration:none;padding:11px 18px;border-radius:999px;font-weight:600;font-size:14px;">Download the PDF</a>
      </div>
      <p style="margin:22px 0 0;font-size:15px;color:#3a3f47;line-height:1.55;">
        Want a second opinion on a community or a specific home? Call or text
        <a href="${guideContact.phoneHref}" style="color:#7d6533;">${guideContact.phoneDisplay}</a>.
        We answer.
      </p>
      <p style="margin:14px 0 0;font-size:15px;color:#3a3f47;">Mike Roland<br/><span style="color:#596170;font-size:13px;">The Roland Team with LPT Realty</span></p>
    </div>
    <div style="padding:16px 8px;text-align:center;font-size:11px;color:#8a8f99;line-height:1.6;">
      ${guideContact.legalName} · ${guideContact.address}<br/>
      You asked for this guide at ${guideContact.origin.replace(/^https?:\/\//, "")}/gated-communities. Equal Housing Opportunity.
    </div>
  </div>`;
}

export function gatedEmailText(firstName?: string): string {
  const name = firstName ? ` ${firstName}` : "";
  return [
    `Your gated communities guide${name}`,
    "",
    "Here it is. It covers what each gate really is, the three layers of costs, and the questions to ask before you tour. Keep it on your phone and take the questions on every tour.",
    "",
    `${gatedGuide.title} (${gatedGuide.part})`,
    gatedGuide.blurb,
    `Download the PDF: ${gatedGuide.pdfUrl}`,
    "",
    `Want a second opinion on a community or a specific home? Call or text ${guideContact.phoneDisplay}. We answer.`,
    "",
    "Mike Roland",
    "The Roland Team with LPT Realty",
    "",
    `${guideContact.legalName} · ${guideContact.address}`,
    `You asked for this guide at ${guideContact.origin.replace(/^https?:\/\//, "")}/gated-communities. Equal Housing Opportunity.`,
  ].join("\n");
}

export async function sendGatedEmail(to: {
  email: string;
  firstName?: string;
}): Promise<{ sent: boolean; reason?: string }> {
  if (!enabled()) return { sent: false, reason: "disabled (GUIDE_EMAIL_ENABLED is \"false\")" };
  const key = process.env.RESEND_API_KEY;
  const from = homeownerFrom();
  if (!key) return { sent: false, reason: "email not configured" };
  if (!to.email) return { sent: false, reason: "missing email" };
  try {
    const resend = new Resend(key);
    const catalog = catalogSend(gatedGuide.slug);
    const { error } = await resend.emails.send({
      from,
      to: to.email,
      subject: catalog.subject,
      html: gatedEmailHtml(to.firstName),
      text: gatedEmailText(to.firstName),
      replyTo: guideContact.email,
      headers: listUnsubscribeMailtoHeaders(),
      tags: catalog.tags,
    });
    if (error) return { sent: false, reason: errMsg(error) };
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: errMsg(e) };
  }
}

/** The Vegas or Phoenix guide email: same shell and sender as the relocation email, one guide. */
export function vegasVsPhoenixEmailHtml(firstName?: string): string {
  const name = firstName ? escapeHtml(firstName) : "";
  return `
  <div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#14161b;">
    <div style="padding:22px 0 16px;text-align:center;font-size:12px;letter-spacing:3px;text-transform:uppercase;color:#7d6533;font-weight:700;">
      The Roland Team
    </div>
    <div style="background:#ffffff;border:1px solid #e6e2da;border-radius:16px;padding:28px;">
      <p style="margin:0 0 6px;font-size:22px;font-weight:600;">Your Vegas or Phoenix guide</p>
      <p style="margin:0 0 20px;font-size:15px;color:#3a3f47;line-height:1.55;">
        ${name ? `Hey ${name}, here` : "Here"} it is. It lines up Las Vegas and Phoenix on taxes, monthly bills, heat, water and paychecks, with worksheets so you can run both with your own numbers. Print the pages and fill them in.
      </p>
      <div style="border:1px solid #e6e2da;border-radius:14px;padding:20px 22px;margin:0 0 14px;">
        <div style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#7d6533;font-weight:700;">${vegasVsPhoenixGuide.part}</div>
        <div style="font-size:20px;font-weight:600;margin:6px 0 4px;color:#14161b;">${escapeHtml(vegasVsPhoenixGuide.title)}</div>
        <div style="font-size:14px;color:#596170;line-height:1.5;margin:0 0 14px;">${escapeHtml(vegasVsPhoenixGuide.blurb)}</div>
        <a href="${vegasVsPhoenixGuide.pdfUrl}" style="display:inline-block;background:#14161b;color:#ffffff;text-decoration:none;padding:11px 18px;border-radius:999px;font-weight:600;font-size:14px;">Download the PDF</a>
      </div>
      <p style="margin:22px 0 0;font-size:15px;color:#3a3f47;line-height:1.55;">
        Want to run your numbers together or put together a game plan? Call or text
        <a href="${guideContact.phoneHref}" style="color:#7d6533;">${guideContact.phoneDisplay}</a>.
        We answer.
      </p>
      <p style="margin:14px 0 0;font-size:15px;color:#3a3f47;">Mike Roland<br/><span style="color:#596170;font-size:13px;">The Roland Team with LPT Realty</span></p>
    </div>
    <div style="padding:16px 8px;text-align:center;font-size:11px;color:#8a8f99;line-height:1.6;">
      ${guideContact.legalName} · ${guideContact.address}<br/>
      You asked for this guide at ${guideContact.origin.replace(/^https?:\/\//, "")}/vegas-vs-phoenix. Equal Housing Opportunity.
    </div>
  </div>`;
}

export function vegasVsPhoenixEmailText(firstName?: string): string {
  const name = firstName ? ` ${firstName}` : "";
  return [
    `Your Vegas or Phoenix guide`,
    "",
    `${name ? `Hey${name}, here` : "Here"} it is. It lines up Las Vegas and Phoenix on taxes, monthly bills, heat, water and paychecks, with worksheets so you can run both with your own numbers. Print the pages and fill them in.`,
    "",
    `${vegasVsPhoenixGuide.title} (${vegasVsPhoenixGuide.part})`,
    vegasVsPhoenixGuide.blurb,
    `Download the PDF: ${vegasVsPhoenixGuide.pdfUrl}`,
    "",
    `Want to run your numbers together or put together a game plan? Call or text ${guideContact.phoneDisplay}. We answer.`,
    "",
    "Mike Roland",
    "The Roland Team with LPT Realty",
    "",
    `${guideContact.legalName} · ${guideContact.address}`,
    `You asked for this guide at ${guideContact.origin.replace(/^https?:\/\//, "")}/vegas-vs-phoenix. Equal Housing Opportunity.`,
  ].join("\n");
}

export async function sendVegasVsPhoenixEmail(to: {
  email: string;
  firstName?: string;
}): Promise<{ sent: boolean; reason?: string }> {
  if (!enabled()) return { sent: false, reason: "disabled (GUIDE_EMAIL_ENABLED is \"false\")" };
  const key = process.env.RESEND_API_KEY;
  const from = homeownerFrom();
  if (!key) return { sent: false, reason: "email not configured" };
  if (!to.email) return { sent: false, reason: "missing email" };
  try {
    const resend = new Resend(key);
    const catalog = catalogSend(vegasVsPhoenixGuide.slug);
    const { error } = await resend.emails.send({
      from,
      to: to.email,
      subject: catalog.subject,
      html: vegasVsPhoenixEmailHtml(to.firstName),
      text: vegasVsPhoenixEmailText(to.firstName),
      replyTo: guideContact.email,
      headers: listUnsubscribeMailtoHeaders(),
      tags: catalog.tags,
    });
    if (error) return { sent: false, reason: errMsg(error) };
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: errMsg(e) };
  }
}

/** The Before You List seller checklist email: same shell and sender as the relocation email, one guide. */
export function sellerPrepEmailHtml(firstName?: string): string {
  const name = firstName ? escapeHtml(firstName) : "";
  return `
  <div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#14161b;">
    <div style="padding:22px 0 16px;text-align:center;font-size:12px;letter-spacing:3px;text-transform:uppercase;color:#7d6533;font-weight:700;">
      The Roland Team
    </div>
    <div style="background:#ffffff;border:1px solid #e6e2da;border-radius:16px;padding:28px;">
      <p style="margin:0 0 6px;font-size:22px;font-weight:600;">Your Before You List checklist</p>
      <p style="margin:0 0 20px;font-size:15px;color:#3a3f47;line-height:1.55;">
        ${name ? `Hey ${name}, here` : "Here"} it is. Nine things to get rid of before you sell, plus a room by room checklist you can print and tape to the fridge.
      </p>
      <div style="border:1px solid #e6e2da;border-radius:14px;padding:20px 22px;margin:0 0 14px;">
        <div style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#7d6533;font-weight:700;">${sellerPrepGuide.part}</div>
        <div style="font-size:20px;font-weight:600;margin:6px 0 4px;color:#14161b;">${escapeHtml(sellerPrepGuide.title)}</div>
        <div style="font-size:14px;color:#596170;line-height:1.5;margin:0 0 14px;">${escapeHtml(sellerPrepGuide.blurb)}</div>
        <a href="${sellerPrepGuide.pdfUrl}" style="display:inline-block;background:#14161b;color:#ffffff;text-decoration:none;padding:11px 18px;border-radius:999px;font-weight:600;font-size:14px;">Download the PDF</a>
      </div>
      <p style="margin:22px 0 0;font-size:15px;color:#3a3f47;line-height:1.55;">
        Want help getting the house ready or putting together a game plan? Call or text
        <a href="${guideContact.phoneHref}" style="color:#7d6533;">${guideContact.phoneDisplay}</a>.
        We answer.
      </p>
      <p style="margin:14px 0 0;font-size:15px;color:#3a3f47;">Mike Roland<br/><span style="color:#596170;font-size:13px;">The Roland Team with LPT Realty</span></p>
    </div>
    <div style="padding:16px 8px;text-align:center;font-size:11px;color:#8a8f99;line-height:1.6;">
      ${guideContact.legalName} · ${guideContact.address}<br/>
      You asked for this checklist at ${guideContact.origin.replace(/^https?:\/\//, "")}/before-you-list. Equal Housing Opportunity.
    </div>
  </div>`;
}

export function sellerPrepEmailText(firstName?: string): string {
  const name = firstName ? ` ${firstName}` : "";
  return [
    `Your Before You List checklist`,
    "",
    `${name ? `Hey${name}, here` : "Here"} it is. Nine things to get rid of before you sell, plus a room by room checklist you can print and tape to the fridge.`,
    "",
    `${sellerPrepGuide.title} (${sellerPrepGuide.part})`,
    sellerPrepGuide.blurb,
    `Download the PDF: ${sellerPrepGuide.pdfUrl}`,
    "",
    `Want help getting the house ready or putting together a game plan? Call or text ${guideContact.phoneDisplay}. We answer.`,
    "",
    "Mike Roland",
    "The Roland Team with LPT Realty",
    "",
    `${guideContact.legalName} · ${guideContact.address}`,
    `You asked for this checklist at ${guideContact.origin.replace(/^https?:\/\//, "")}/before-you-list. Equal Housing Opportunity.`,
  ].join("\n");
}

export async function sendSellerPrepEmail(to: {
  email: string;
  firstName?: string;
}): Promise<{ sent: boolean; reason?: string }> {
  if (!enabled()) return { sent: false, reason: "disabled (GUIDE_EMAIL_ENABLED is \"false\")" };
  const key = process.env.RESEND_API_KEY;
  const from = homeownerFrom();
  if (!key) return { sent: false, reason: "email not configured" };
  if (!to.email) return { sent: false, reason: "missing email" };
  try {
    const resend = new Resend(key);
    const { error } = await resend.emails.send({
      from,
      to: to.email,
      subject: "Your Before You List checklist",
      html: sellerPrepEmailHtml(to.firstName),
      text: sellerPrepEmailText(to.firstName),
      replyTo: guideContact.email,
      headers: listUnsubscribeMailtoHeaders(),
    });
    if (error) return { sent: false, reason: errMsg(error) };
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: errMsg(e) };
  }
}

/** The investor guide email: same shell and sender as the relocation email, one guide. */
export function investorEmailHtml(firstName?: string): string {
  const name = firstName ? escapeHtml(firstName) : "";
  return `
  <div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#14161b;">
    <div style="padding:22px 0 16px;text-align:center;font-size:12px;letter-spacing:3px;text-transform:uppercase;color:#7d6533;font-weight:700;">
      The Roland Team
    </div>
    <div style="background:#ffffff;border:1px solid #e6e2da;border-radius:16px;padding:28px;">
      <p style="margin:0 0 6px;font-size:22px;font-weight:600;">Your investor guide${name ? `, ${name}` : ""}</p>
      <p style="margin:0 0 20px;font-size:15px;color:#3a3f47;line-height:1.55;">
        Here it is. It covers the four ways to rent a Las Vegas house, the rules to check first, and a worksheet to run any house four ways. Keep it handy before you write an offer.
      </p>
      <div style="border:1px solid #e6e2da;border-radius:14px;padding:20px 22px;margin:0 0 14px;">
        <div style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#7d6533;font-weight:700;">${investorGuide.part}</div>
        <div style="font-size:20px;font-weight:600;margin:6px 0 4px;color:#14161b;">${escapeHtml(investorGuide.title)}</div>
        <div style="font-size:14px;color:#596170;line-height:1.5;margin:0 0 14px;">${escapeHtml(investorGuide.blurb)}</div>
        <a href="${investorGuide.pdfUrl}" style="display:inline-block;background:#14161b;color:#ffffff;text-decoration:none;padding:11px 18px;border-radius:999px;font-weight:600;font-size:14px;">Download the PDF</a>
      </div>
      <p style="margin:22px 0 0;font-size:15px;color:#3a3f47;line-height:1.55;">
        Want help running the numbers on a house? Send me an address or the strategy you like. Call or text
        <a href="${guideContact.phoneHref}" style="color:#7d6533;">${guideContact.phoneDisplay}</a>.
        We answer.
      </p>
      <p style="margin:14px 0 0;font-size:15px;color:#3a3f47;">Mike Roland<br/><span style="color:#596170;font-size:13px;">The Roland Team with LPT Realty</span></p>
    </div>
    <div style="padding:16px 8px;text-align:center;font-size:11px;color:#8a8f99;line-height:1.6;">
      ${guideContact.legalName} · ${guideContact.address}<br/>
      You asked for this guide at ${guideContact.origin.replace(/^https?:\/\//, "")}/investing. Equal Housing Opportunity.
    </div>
  </div>`;
}

export function investorEmailText(firstName?: string): string {
  const name = firstName ? ` ${firstName}` : "";
  return [
    `Your investor guide${name}`,
    "",
    "Here it is. It covers the four ways to rent a Las Vegas house, the rules to check first, and a worksheet to run any house four ways. Keep it handy before you write an offer.",
    "",
    `${investorGuide.title} (${investorGuide.part})`,
    investorGuide.blurb,
    `Download the PDF: ${investorGuide.pdfUrl}`,
    "",
    `Want help running the numbers on a house? Send me an address or the strategy you like. Call or text ${guideContact.phoneDisplay}. We answer.`,
    "",
    "Mike Roland",
    "The Roland Team with LPT Realty",
    "",
    `${guideContact.legalName} · ${guideContact.address}`,
    `You asked for this guide at ${guideContact.origin.replace(/^https?:\/\//, "")}/investing. Equal Housing Opportunity.`,
  ].join("\n");
}

export async function sendInvestorEmail(to: {
  email: string;
  firstName?: string;
}): Promise<{ sent: boolean; reason?: string }> {
  if (!enabled()) return { sent: false, reason: "disabled (GUIDE_EMAIL_ENABLED is \"false\")" };
  const key = process.env.RESEND_API_KEY;
  const from = homeownerFrom();
  if (!key) return { sent: false, reason: "email not configured" };
  if (!to.email) return { sent: false, reason: "missing email" };
  try {
    const resend = new Resend(key);
    const catalog = catalogSend(investorGuide.slug);
    const { error } = await resend.emails.send({
      from,
      to: to.email,
      subject: catalog.subject,
      html: investorEmailHtml(to.firstName),
      text: investorEmailText(to.firstName),
      replyTo: guideContact.email,
      headers: listUnsubscribeMailtoHeaders(),
      tags: catalog.tags,
    });
    if (error) return { sent: false, reason: errMsg(error) };
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: errMsg(e) };
  }
}


/** The Boulder City guide email: same shell and sender as the relocation email, one guide. */
export function boulderEmailHtml(firstName?: string): string {
  const name = firstName ? escapeHtml(firstName) : "";
  return `
  <div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#14161b;">
    <div style="padding:22px 0 16px;text-align:center;font-size:12px;letter-spacing:3px;text-transform:uppercase;color:#7d6533;font-weight:700;">
      The Roland Team
    </div>
    <div style="background:#ffffff;border:1px solid #e6e2da;border-radius:16px;padding:28px;">
      <p style="margin:0 0 6px;font-size:22px;font-weight:600;">Your Boulder City guide${name ? `, ${name}` : ""}</p>
      <p style="margin:0 0 20px;font-size:15px;color:#3a3f47;line-height:1.55;">
        Here it is. It covers what you give up, what you get, and the checks to run before you write an offer in Boulder City. Keep it handy for your test drive weekend.
      </p>
      <div style="border:1px solid #e6e2da;border-radius:14px;padding:20px 22px;margin:0 0 14px;">
        <div style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#7d6533;font-weight:700;">${boulderGuide.part}</div>
        <div style="font-size:20px;font-weight:600;margin:6px 0 4px;color:#14161b;">${escapeHtml(boulderGuide.title)}</div>
        <div style="font-size:14px;color:#596170;line-height:1.5;margin:0 0 14px;">${escapeHtml(boulderGuide.blurb)}</div>
        <a href="${boulderGuide.pdfUrl}" style="display:inline-block;background:#14161b;color:#ffffff;text-decoration:none;padding:11px 18px;border-radius:999px;font-weight:600;font-size:14px;">Download the PDF</a>
      </div>
      <p style="margin:22px 0 0;font-size:15px;color:#3a3f47;line-height:1.55;">
        Thinking about a Boulder City house? Send me an address or tell me what you are after. Call or text
        <a href="${guideContact.phoneHref}" style="color:#7d6533;">${guideContact.phoneDisplay}</a>.
        We answer.
      </p>
      <p style="margin:14px 0 0;font-size:15px;color:#3a3f47;">Mike Roland<br/><span style="color:#596170;font-size:13px;">The Roland Team with LPT Realty</span></p>
    </div>
    <div style="padding:16px 8px;text-align:center;font-size:11px;color:#8a8f99;line-height:1.6;">
      ${guideContact.legalName} · ${guideContact.address}<br/>
      You asked for this guide at ${guideContact.origin.replace(/^https?:\/\//, "")}/boulder-city. Equal Housing Opportunity.
    </div>
  </div>`;
}

export function boulderEmailText(firstName?: string): string {
  const name = firstName ? ` ${firstName}` : "";
  return [
    `Your Boulder City guide${name}`,
    "",
    "Here it is. It covers what you give up, what you get, and the checks to run before you write an offer in Boulder City. Keep it handy for your test drive weekend.",
    "",
    `${boulderGuide.title} (${boulderGuide.part})`,
    boulderGuide.blurb,
    `Download the PDF: ${boulderGuide.pdfUrl}`,
    "",
    `Thinking about a Boulder City house? Send me an address or tell me what you are after. Call or text ${guideContact.phoneDisplay}. We answer.`,
    "",
    "Mike Roland",
    "The Roland Team with LPT Realty",
    "",
    `${guideContact.legalName} · ${guideContact.address}`,
    `You asked for this guide at ${guideContact.origin.replace(/^https?:\/\//, "")}/boulder-city. Equal Housing Opportunity.`,
  ].join("\n");
}

export async function sendBoulderEmail(to: {
  email: string;
  firstName?: string;
}): Promise<{ sent: boolean; reason?: string }> {
  if (!enabled()) return { sent: false, reason: "disabled (GUIDE_EMAIL_ENABLED is \"false\")" };
  const key = process.env.RESEND_API_KEY;
  const from = homeownerFrom();
  if (!key) return { sent: false, reason: "email not configured" };
  if (!to.email) return { sent: false, reason: "missing email" };
  try {
    const resend = new Resend(key);
    const catalog = catalogSend(boulderGuide.slug);
    const { error } = await resend.emails.send({
      from,
      to: to.email,
      subject: catalog.subject,
      html: boulderEmailHtml(to.firstName),
      text: boulderEmailText(to.firstName),
      replyTo: guideContact.email,
      headers: listUnsubscribeMailtoHeaders(),
      tags: catalog.tags,
    });
    if (error) return { sent: false, reason: errMsg(error) };
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: errMsg(e) };
  }
}

/** The New Construction guide email: same shell and sender as the relocation email, one guide. */
export function newConstructionEmailHtml(firstName?: string): string {
  const name = firstName ? escapeHtml(firstName) : "";
  return `
  <div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#14161b;">
    <div style="padding:22px 0 16px;text-align:center;font-size:12px;letter-spacing:3px;text-transform:uppercase;color:#7d6533;font-weight:700;">
      The Roland Team
    </div>
    <div style="background:#ffffff;border:1px solid #e6e2da;border-radius:16px;padding:28px;">
      <p style="margin:0 0 6px;font-size:22px;font-weight:600;">Your New Construction guide${name ? `, ${name}` : ""}</p>
      <p style="margin:0 0 20px;font-size:15px;color:#3a3f47;line-height:1.55;">
        Here it is. It covers how to read a builder incentive, what each home really costs, and a checklist to print and bring to every model home.
      </p>
      <div style="border:1px solid #e6e2da;border-radius:14px;padding:20px 22px;margin:0 0 14px;">
        <div style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#7d6533;font-weight:700;">${newConstructionGuide.part}</div>
        <div style="font-size:20px;font-weight:600;margin:6px 0 4px;color:#14161b;">${escapeHtml(newConstructionGuide.title)}</div>
        <div style="font-size:14px;color:#596170;line-height:1.5;margin:0 0 14px;">${escapeHtml(newConstructionGuide.blurb)}</div>
        <a href="${newConstructionGuide.pdfUrl}" style="display:inline-block;background:#14161b;color:#ffffff;text-decoration:none;padding:11px 18px;border-radius:999px;font-weight:600;font-size:14px;">Download the PDF</a>
      </div>
      <p style="margin:22px 0 0;font-size:15px;color:#3a3f47;line-height:1.55;">
        Thinking about a new build? Before you visit a model home, send me the builder or the community. Call or text
        <a href="${guideContact.phoneHref}" style="color:#7d6533;">${guideContact.phoneDisplay}</a>.
        We answer.
      </p>
      <p style="margin:14px 0 0;font-size:15px;color:#3a3f47;">Mike Roland<br/><span style="color:#596170;font-size:13px;">The Roland Team with LPT Realty</span></p>
    </div>
    <div style="padding:16px 8px;text-align:center;font-size:11px;color:#8a8f99;line-height:1.6;">
      ${guideContact.legalName} · ${guideContact.address}<br/>
      You asked for this guide at ${guideContact.origin.replace(/^https?:\/\//, "")}/new-build. Equal Housing Opportunity.
    </div>
  </div>`;
}

export function newConstructionEmailText(firstName?: string): string {
  const name = firstName ? ` ${firstName}` : "";
  return [
    `Your New Construction guide${name}`,
    "",
    "Here it is. It covers how to read a builder incentive, what each home really costs, and a checklist to print and bring to every model home.",
    "",
    `${newConstructionGuide.title} (${newConstructionGuide.part})`,
    newConstructionGuide.blurb,
    `Download the PDF: ${newConstructionGuide.pdfUrl}`,
    "",
    `Thinking about a new build? Before you visit a model home, send me the builder or the community. Call or text ${guideContact.phoneDisplay}. We answer.`,
    "",
    "Mike Roland",
    "The Roland Team with LPT Realty",
    "",
    `${guideContact.legalName} · ${guideContact.address}`,
    `You asked for this guide at ${guideContact.origin.replace(/^https?:\/\//, "")}/new-build. Equal Housing Opportunity.`,
  ].join("\n");
}

export async function sendNewConstructionEmail(to: {
  email: string;
  firstName?: string;
}): Promise<{ sent: boolean; reason?: string }> {
  if (!enabled()) return { sent: false, reason: "disabled (GUIDE_EMAIL_ENABLED is \"false\")" };
  const key = process.env.RESEND_API_KEY;
  const from = homeownerFrom();
  if (!key) return { sent: false, reason: "email not configured" };
  if (!to.email) return { sent: false, reason: "missing email" };
  try {
    const resend = new Resend(key);
    const catalog = catalogSend(newConstructionGuide.slug);
    const { error } = await resend.emails.send({
      from,
      to: to.email,
      subject: catalog.subject,
      html: newConstructionEmailHtml(to.firstName),
      text: newConstructionEmailText(to.firstName),
      replyTo: guideContact.email,
      headers: listUnsubscribeMailtoHeaders(),
      tags: catalog.tags,
    });
    if (error) return { sent: false, reason: errMsg(error) };
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: errMsg(e) };
  }
}

/** The Don't Get Burned guide email: same shell and sender as the relocation email, one guide. */
export function burnedEmailHtml(firstName?: string): string {
  const name = firstName ? escapeHtml(firstName) : "";
  return `
  <div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#14161b;">
    <div style="padding:22px 0 16px;text-align:center;font-size:12px;letter-spacing:3px;text-transform:uppercase;color:#7d6533;font-weight:700;">
      The Roland Team
    </div>
    <div style="background:#ffffff;border:1px solid #e6e2da;border-radius:16px;padding:28px;">
      <p style="margin:0 0 6px;font-size:22px;font-weight:600;">Your Don't Get Burned guide</p>
      <p style="margin:0 0 20px;font-size:15px;color:#3a3f47;line-height:1.55;">
        ${name ? `Hey ${name}, here` : "Here"} it is. It covers six things to sort out before you move, from the July heat to how your agent gets paid, with a checklist on every page.
      </p>
      <div style="border:1px solid #e6e2da;border-radius:14px;padding:20px 22px;margin:0 0 14px;">
        <div style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#7d6533;font-weight:700;">${burnedGuide.part}</div>
        <div style="font-size:20px;font-weight:600;margin:6px 0 4px;color:#14161b;">${escapeHtml(burnedGuide.title)}</div>
        <div style="font-size:14px;color:#596170;line-height:1.5;margin:0 0 14px;">${escapeHtml(burnedGuide.blurb)}</div>
        <a href="${burnedGuide.pdfUrl}" style="display:inline-block;background:#14161b;color:#ffffff;text-decoration:none;padding:11px 18px;border-radius:999px;font-weight:600;font-size:14px;">Download the PDF</a>
      </div>
      <p style="margin:22px 0 0;font-size:15px;color:#3a3f47;line-height:1.55;">
        Page 8 mentions the New Construction vs Resale guide. You can get it free here:
        <a href="${guideContact.origin}/new-build" style="color:#7d6533;">${guideContact.origin.replace(/^https?:\/\//, "")}/new-build</a>.
      </p>
      <p style="margin:14px 0 0;font-size:15px;color:#3a3f47;line-height:1.55;">
        Moving soon? Send me the area you&apos;re looking at and your timeline. Call or text
        <a href="${guideContact.phoneHref}" style="color:#7d6533;">${guideContact.phoneDisplay}</a>.
        We answer.
      </p>
      <p style="margin:14px 0 0;font-size:15px;color:#3a3f47;">Mike Roland<br/><span style="color:#596170;font-size:13px;">The Roland Team with LPT Realty</span></p>
    </div>
    <div style="padding:16px 8px;text-align:center;font-size:11px;color:#8a8f99;line-height:1.6;">
      ${guideContact.legalName} · ${guideContact.address}<br/>
      You asked for this guide at ${guideContact.origin.replace(/^https?:\/\//, "")}/dont-get-burned. Equal Housing Opportunity.
    </div>
  </div>`;
}

export function burnedEmailText(firstName?: string): string {
  const name = firstName ? ` ${firstName}` : "";
  return [
    `Your Don't Get Burned guide`,
    "",
    `${name ? `Hey${name}, here` : "Here"} it is. It covers six things to sort out before you move, from the July heat to how your agent gets paid, with a checklist on every page.`,
    "",
    `${burnedGuide.title} (${burnedGuide.part})`,
    burnedGuide.blurb,
    `Download the PDF: ${burnedGuide.pdfUrl}`,
    "",
    `Page 8 mentions the New Construction vs Resale guide. You can get it free here: ${guideContact.origin}/new-build`,
    "",
    `Moving soon? Send me the area you're looking at and your timeline. Call or text ${guideContact.phoneDisplay}. We answer.`,
    "",
    "Mike Roland",
    "The Roland Team with LPT Realty",
    "",
    `${guideContact.legalName} · ${guideContact.address}`,
    `You asked for this guide at ${guideContact.origin.replace(/^https?:\/\//, "")}/dont-get-burned. Equal Housing Opportunity.`,
  ].join("\n");
}

export async function sendBurnedEmail(to: {
  email: string;
  firstName?: string;
}): Promise<{ sent: boolean; reason?: string }> {
  if (!enabled()) return { sent: false, reason: "disabled (GUIDE_EMAIL_ENABLED is \"false\")" };
  const key = process.env.RESEND_API_KEY;
  const from = homeownerFrom();
  if (!key) return { sent: false, reason: "email not configured" };
  if (!to.email) return { sent: false, reason: "missing email" };
  try {
    const resend = new Resend(key);
    const catalog = catalogSend(burnedGuide.slug);
    const { error } = await resend.emails.send({
      from,
      to: to.email,
      subject: catalog.subject,
      html: burnedEmailHtml(to.firstName),
      text: burnedEmailText(to.firstName),
      replyTo: guideContact.email,
      headers: listUnsubscribeMailtoHeaders(),
      tags: catalog.tags,
    });
    if (error) return { sent: false, reason: errMsg(error) };
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: errMsg(e) };
  }
}
