/**
 * Homeowner value email via Resend. Sends the periodic "your home value update"
 * with the current estimate, trend, and a button to the private dashboard.
 * Gated on RESEND_API_KEY + HOMEOWNER_FROM_EMAIL; returns {sent:false} when not
 * configured so the digest job runs harmlessly before email is provisioned.
 *
 * CAN-SPAM: every send includes a one-click unsubscribe and a postal identity.
 *
 * SENDING IS OFF BY DEFAULT. Every send in this module first checks
 * HOMEOWNER_EMAIL_ENABLED (see sendingEnabled() below). Two of the three
 * senders fire from live public funnels (the home-value estimator and the cash
 * offer form), not just the weekly cron, so the switch lives here at the mailer
 * rather than on the schedule: that is the only place that catches all of them.
 */
import { Resend } from "resend";
import {
  homeownerBrand,
  dashboardUrl,
  homeownerFrom,
  unsubscribeUrl,
  listUnsubscribeHeaders,
  listUnsubscribeMailtoHeaders,
  footerAddress,
  postalAddressBlock,
} from "./brand";
import { homeownerStore, latestEstimate, appreciation, persistenceBlock, type Homeowner } from "./store";
import { resendEmailKindTags } from "@/lib/email/clickKind";

const money = (n: number) =>
  n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif";

/* eslint-disable @typescript-eslint/no-explicit-any */
/** Readable message from a Resend error object / thrown value (avoids "[object Object]"). */
function errMsg(e: unknown): string {
  if (!e) return "unknown error";
  if (typeof e === "string") return e;
  const m = (e as any)?.message ?? (e as any)?.error?.message ?? (e as any)?.name;
  if (typeof m === "string" && m) return m;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}
/* eslint-enable @typescript-eslint/no-explicit-any */

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function homeAddressLine(h: Homeowner): string {
  return [h.address, h.city, `${h.state} ${h.zip}`.trim()].filter(Boolean).join(", ");
}

function preparedFor(h: Homeowner): string {
  const name = h.firstName?.trim() || "you";
  const addr = homeAddressLine(h);
  return addr ? `Prepared for ${escapeHtml(name)}<br>${escapeHtml(addr)}` : `Prepared for ${escapeHtml(name)}`;
}

function rangeMarkerPct(value: number, low: number, high: number): number {
  if (!(high > low)) return 50;
  const pct = ((value - low) / (high - low)) * 100;
  return Math.round(Math.min(96, Math.max(4, pct)));
}

/**
 * Email-safe likely-range bar. Outlook and Gmail drop position:absolute and
 * CSS gradients, so the track is a table of bgcolor cells and the marker is a
 * 12px dark cell sitting in the same row.
 */
function likelyRangeBar(value: number, low: number, high: number): string {
  const pct = rangeMarkerPct(value, low, high);
  const left = pct;
  const right = 100 - pct;
  return `
    <table role="presentation" width="360" cellpadding="0" cellspacing="0" border="0" align="center" style="width:360px;max-width:100%;margin:26px auto 0 auto;">
      <tr>
        <td width="${left}%" valign="middle" style="padding:0;font-size:0;line-height:0;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
            <tr>
              <td height="6" bgcolor="#d9c38a" style="height:6px;background-color:#d9c38a;font-size:0;line-height:6px;border-radius:3px 0 0 3px;">&nbsp;</td>
            </tr>
          </table>
        </td>
        <td width="12" valign="middle" style="width:12px;padding:0 0 0 0;">
          <table role="presentation" width="12" cellpadding="0" cellspacing="0" border="0">
            <tr>
              <td width="12" height="12" bgcolor="#1d1d1f" style="width:12px;height:12px;background-color:#1d1d1f;border-radius:6px;font-size:0;line-height:12px;">&nbsp;</td>
            </tr>
          </table>
        </td>
        <td width="${right}%" valign="middle" style="padding:0;font-size:0;line-height:0;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
            <tr>
              <td height="6" bgcolor="#d9c38a" style="height:6px;background-color:#d9c38a;font-size:0;line-height:6px;border-radius:0 3px 3px 0;">&nbsp;</td>
            </tr>
          </table>
        </td>
      </tr>
      <tr>
        <td colspan="3" style="padding:10px 0 0 0;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
            <tr>
              <td align="left" style="font-family:${FONT};font-size:13px;line-height:18px;color:#6e6e73;">${money(low)}</td>
              <td align="center" style="font-family:${FONT};font-size:13px;line-height:18px;color:#1d1d1f;font-weight:500;">Likely range</td>
              <td align="right" style="font-family:${FONT};font-size:13px;line-height:18px;color:#6e6e73;">${money(high)}</td>
            </tr>
          </table>
        </td>
      </tr>
    </table>`;
}

function featureTiles(): string {
  const tile = (title: string, blurb: string) => `
    <td width="33%" valign="top" bgcolor="#f5f5f7" style="width:33%;background-color:#f5f5f7;border-radius:14px;padding:20px 14px;text-align:center;">
      <div style="font-family:${FONT};font-size:15px;line-height:20px;font-weight:600;color:#1d1d1f;">${title}</div>
      <div style="margin-top:6px;font-family:${FONT};font-size:13px;line-height:18px;color:#6e6e73;">${blurb}</div>
    </td>`;
  return `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0;">
      <tr>
        ${tile("Recent Sales", "Nearby homes that recently sold")}
        <td width="8" style="width:8px;font-size:0;line-height:0;">&nbsp;</td>
        ${tile("Live Rates", "Current mortgage rates")}
        <td width="8" style="width:8px;font-size:0;line-height:0;">&nbsp;</td>
        ${tile("Home Equity", "Your estimated equity")}
      </tr>
    </table>`;
}

function pillButton(href: string, label: string): string {
  return `
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center">
      <tr>
        <td align="center" bgcolor="#1d1d1f" style="background-color:#1d1d1f;border-radius:980px;">
          <a href="${escapeHtml(href)}" style="display:inline-block;padding:14px 30px;font-family:${FONT};font-size:17px;line-height:22px;font-weight:500;color:#ffffff;text-decoration:none;border-radius:980px;">${escapeHtml(label)}</a>
        </td>
      </tr>
    </table>`;
}

function signOff(): string {
  const phone = escapeHtml(homeownerBrand.phone);
  return `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr>
        <td style="border-top:1px solid #e8e8ed;padding-top:28px;text-align:center;">
          <div style="font-family:${FONT};font-size:14px;line-height:21px;color:#6e6e73;">Questions? Reply directly. It comes straight to me. Or call <a href="tel:${phone}" style="color:#6e6e73;text-decoration:none;white-space:nowrap;">${phone}</a>.</div>
          <div style="margin-top:10px;font-family:${FONT};font-size:15px;line-height:20px;font-weight:600;color:#1d1d1f;">Mike Roland</div>
          <div style="font-family:${FONT};font-size:13px;line-height:18px;color:#86868b;">The Roland Team</div>
        </td>
      </tr>
    </table>`;
}

function canSpamFooter(unsub: string, reasonLine: string): string {
  return `
    <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" align="center" style="width:600px;max-width:600px;margin:0 auto;">
      <tr>
        <td align="center" style="padding:24px 20px 0 20px;font-family:${FONT};font-size:12px;line-height:18px;color:#86868b;text-align:center;">
          <div>${escapeHtml(homeownerBrand.legalName)} · ${escapeHtml(footerAddress())}</div>
          <div>Automated estimate, not an appraisal. Equal Housing Opportunity.</div>
          <div>${escapeHtml(reasonLine)} <a href="${escapeHtml(unsub)}" style="color:#86868b;text-decoration:underline;">Unsubscribe</a>.</div>
        </td>
      </tr>
    </table>`;
}

function editorialShell(opts: {
  preheader: string;
  eyebrow: string;
  headline: string;
  prepared: string;
  valueBlock: string;
  bodyCopy: string;
  ctaHref: string;
  ctaLabel: string;
  unsub: string;
  reasonLine: string;
}): string {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>${escapeHtml(opts.headline.replace(/<br\s*\/?>/gi, " "))}</title>
  <!--[if mso]>
  <style type="text/css">
    body, table, td, a { font-family: Arial, Helvetica, sans-serif !important; }
  </style>
  <![endif]-->
</head>
<body style="margin:0;padding:0;background-color:#f5f5f7;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(opts.preheader)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f5f5f7" style="background-color:#f5f5f7;">
    <tr>
      <td align="center" style="padding:24px 12px 40px 12px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" align="center" bgcolor="#ffffff" style="width:600px;max-width:600px;background-color:#ffffff;border-radius:18px;">
          <tr>
            <td align="center" style="padding:22px 40px;border-bottom:1px solid #e8e8ed;font-family:${FONT};font-size:13px;line-height:18px;font-weight:600;letter-spacing:0.14em;color:#1d1d1f;">
              THE ROLAND TEAM
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:56px 48px 0 48px;">
              <div style="font-family:${FONT};font-size:14px;line-height:20px;font-weight:600;color:#b08d3c;letter-spacing:0.02em;">${opts.eyebrow}</div>
              <div style="margin-top:10px;font-family:${FONT};font-size:40px;line-height:44px;font-weight:700;letter-spacing:-0.025em;color:#1d1d1f;">${opts.headline}</div>
              <div style="margin-top:14px;font-family:${FONT};font-size:17px;line-height:24px;color:#6e6e73;">${opts.prepared}</div>
            </td>
          </tr>
          ${opts.valueBlock}
          <tr>
            <td style="padding:44px 32px 0 32px;">
              ${featureTiles()}
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:44px 64px 0 64px;font-family:${FONT};font-size:17px;line-height:26px;color:#1d1d1f;">
              ${opts.bodyCopy}
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:32px 48px 0 48px;">
              ${pillButton(opts.ctaHref, opts.ctaLabel)}
            </td>
          </tr>
          <tr>
            <td style="padding:40px 64px 48px 64px;">
              ${signOff()}
            </td>
          </tr>
        </table>
        ${canSpamFooter(opts.unsub, opts.reasonLine)}
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function estimateValueBlock(value: number, low?: number, high?: number, extraHtml = ""): string {
  const range = low && high ? likelyRangeBar(value, low, high) : "";
  return `
          <tr>
            <td align="center" style="padding:44px 48px 0 48px;">
              <div style="font-family:${FONT};font-size:13px;line-height:18px;color:#86868b;letter-spacing:0.01em;">Estimated value</div>
              <div style="margin-top:4px;font-family:${FONT};font-size:76px;line-height:82px;font-weight:700;letter-spacing:-0.035em;color:#1d1d1f;">${money(value)}</div>
              ${range}
              ${extraHtml}
            </td>
          </tr>`;
}

function welcomeReasonLine(reason: "requested" | "seller-lead"): string {
  return reason === "seller-lead"
    ? `You're receiving this because you asked about selling your home with ${homeownerBrand.name}.`
    : "You're receiving this because you requested your home value.";
}

function welcomeHtml(h: Homeowner, reason: "requested" | "seller-lead" = "requested"): string {
  const latest = latestEstimate(h);
  const url = dashboardUrl(h.token);
  const unsub = unsubscribeUrl(h.token);
  const city = h.city || "Las Vegas";
  if (latest) {
    return editorialShell({
      preheader: `Your private home value dashboard for ${homeAddressLine(h) || `your ${city} home`} is ready.`,
      eyebrow: "Private home value dashboard",
      headline: "Your home value,<br>in one place.",
      prepared: preparedFor(h),
      valueBlock: estimateValueBlock(latest.value, latest.low, latest.high),
      bodyCopy: `It's Mike with The Roland Team. Your private home value dashboard is ready.<div style="margin-top:12px;font-size:15px;line-height:23px;color:#6e6e73;">I'll keep an eye on your home's value and send you updates as the ${escapeHtml(city)} market moves, including recent nearby sales, mortgage rates, and your estimated equity.</div>`,
      ctaHref: url,
      ctaLabel: "View my home dashboard",
      unsub,
      reasonLine: welcomeReasonLine(reason),
    });
  }
  return editorialShell({
    preheader: `A few home details will let me finish the valuation for ${homeAddressLine(h) || `your ${city} home`}.`,
    eyebrow: "Private home value dashboard",
    headline: "Let's finish your<br>home valuation.",
    prepared: preparedFor(h),
    valueBlock: "",
    bodyCopy: `It's Mike with The Roland Team. To run your home's current value I need a few details: beds, baths, and square footage.<div style="margin-top:12px;font-size:15px;line-height:23px;color:#6e6e73;">Add them on your private dashboard and I'll send your estimate right over. Nearby sales, mortgage rates, and equity will be waiting there too.</div>`,
    ctaHref: url,
    ctaLabel: "Add my home details",
    unsub,
    reasonLine: welcomeReasonLine(reason),
  });
}

function html(h: Homeowner): string {
  const latest = latestEstimate(h)!;
  const appr = appreciation(h);
  const url = dashboardUrl(h.token);
  const unsub = unsubscribeUrl(h.token);
  const city = h.city || "Las Vegas";
  const movement = appr
    ? `<div style="margin-top:18px;font-family:${FONT};font-size:15px;line-height:22px;color:#6e6e73;">Since I started tracking it, your estimate is <strong style="color:#1d1d1f;">${appr.abs >= 0 ? "up" : "down"} ${money(Math.abs(appr.abs))}</strong> (${appr.pct >= 0 ? "+" : "-"}${Math.abs(appr.pct).toFixed(1)}%).</div>`
    : "";
  return editorialShell({
    preheader: `Your latest home value update for ${homeAddressLine(h) || `your ${city} home`}.`,
    eyebrow: "Monthly home value update",
    headline: "Your home value,<br>this month.",
    prepared: preparedFor(h),
    valueBlock: estimateValueBlock(latest.value, latest.low, latest.high, movement),
    bodyCopy: `It's Mike with The Roland Team. Here is where ${h.address ? escapeHtml(h.address) : "your home"} stands this month.<div style="margin-top:12px;font-size:15px;line-height:23px;color:#6e6e73;">The number only tells part of the story. Your private dashboard shows nearby homes that sold, this week's mortgage rates, and your estimated equity.</div>`,
    ctaHref: url,
    ctaLabel: "View my home dashboard",
    unsub,
    reasonLine: "You're receiving this because you asked for home value updates from The Roland Team.",
  });
}

/** Subject for the value email. Leads with the change when meaningful, never a
 * loss. Exported so the admin value-email test route can show the real subject. */
export function valueEmailSubject(h: Homeowner): string {
  const appr = appreciation(h);
  const city = h.city || "Las Vegas";
  return appr && appr.abs >= 1000
    ? `Your ${city} home is up about ${money(appr.abs)}`
    : `Your ${city} home, my latest estimate`;
}

export function welcomeEmailSubject(h: Homeowner): string {
  return latestEstimate(h)
    ? `Your ${h.city || "Las Vegas"} home value dashboard`
    : `A couple details to value your ${h.city || "Las Vegas"} home`;
}

/** The value-email body HTML, exposed for the admin value-email preview/test. */
export function renderValueEmailHtml(h: Homeowner): string {
  return html(h);
}

export function renderWelcomeEmailHtml(
  h: Homeowner,
  reason: "requested" | "seller-lead" = "requested",
): string {
  return welcomeHtml(h, reason);
}

// ---- Plain-text alternatives. Every send ships both; an HTML-only message is a
// ---- spam signal and some clients render only the text part.

function valueText(h: Homeowner): string {
  const latest = latestEstimate(h)!;
  const appr = appreciation(h);
  const lines = [
    `Hi ${h.firstName || "there"}, it's Mike with ${homeownerBrand.name}. Here is where ${h.address || "your home"} stands this month.`,
    "",
    `Estimated value: ${money(latest.value)}`,
  ];
  if (latest.low && latest.high) lines.push(`Likely range: ${money(latest.low)} to ${money(latest.high)}`);
  if (appr) {
    lines.push(
      `Since I started tracking it, your estimate is ${appr.abs >= 0 ? "up" : "down"} ${money(Math.abs(appr.abs))} (${appr.pct >= 0 ? "+" : "-"}${Math.abs(appr.pct).toFixed(1)}%).`,
    );
  }
  lines.push(
    "",
    "The number only tells part of the story. Your private dashboard shows nearby homes that sold, this week's mortgage rates, and your estimated equity.",
    "",
    `View my home dashboard: ${dashboardUrl(h.token)}`,
    "",
    `Questions? Reply directly. It comes straight to me. Or call ${homeownerBrand.phone}.`,
    "",
    "Mike Roland",
    "The Roland Team",
    "",
    `${homeownerBrand.legalName} · ${footerAddress()}`,
    "Automated estimate, not an appraisal. Equal Housing Opportunity.",
    "You're receiving this because you asked for home value updates from The Roland Team.",
    `Unsubscribe: ${unsubscribeUrl(h.token)}`,
  );
  return lines.join("\n");
}

/** The value-email plain text, exposed for the admin value-email preview/test. */
export function renderValueEmailText(h: Homeowner): string {
  return valueText(h);
}

function welcomeText(h: Homeowner, reason: "requested" | "seller-lead" = "requested"): string {
  const latest = latestEstimate(h);
  const hi = h.firstName ? `, ${h.firstName}` : "";
  const addr = homeAddressLine(h);
  const city = h.city || "Las Vegas";
  const lines = latest
    ? [
        `Your home value dashboard is ready${hi}.`,
        addr,
        "",
        `Estimated value: ${money(latest.value)}`,
        ...(latest.low && latest.high ? [`Likely range: ${money(latest.low)} to ${money(latest.high)}`] : []),
        "",
        `It's Mike with The Roland Team. I'll keep an eye on your home's value and send you updates as the ${city} market moves, including recent nearby sales, mortgage rates, and your estimated equity.`,
        "",
        `View my home dashboard: ${dashboardUrl(h.token)}`,
      ]
    : [
        `Let's finish your home valuation${hi}.`,
        addr,
        "",
        "It's Mike with The Roland Team. To run your home's current value I need a few details: beds, baths, and square footage. Add them on your private dashboard and I'll send your estimate right over.",
        "",
        `Add my home details: ${dashboardUrl(h.token)}`,
      ];
  lines.push(
    "",
    `Questions? Reply directly. It comes straight to me. Or call ${homeownerBrand.phone}.`,
    "",
    "Mike Roland",
    "The Roland Team",
    "",
    `${homeownerBrand.legalName} · ${footerAddress()}`,
    "Automated estimate, not an appraisal. Equal Housing Opportunity.",
    welcomeReasonLine(reason),
    `Unsubscribe: ${unsubscribeUrl(h.token)}`,
  );
  return lines.join("\n");
}

export function renderWelcomeEmailText(
  h: Homeowner,
  reason: "requested" | "seller-lead" = "requested",
): string {
  return welcomeText(h, reason);
}

function cashOfferText(to: { firstName?: string; address?: string }): string {
  return [
    `Got your cash-offer request${to.firstName ? `, ${to.firstName}` : ""}.`,
    "",
    `Thanks for reaching out${to.address ? ` about ${to.address}` : ""}. It's Mike. I'll review your home and get back to you shortly with your cash-offer options, plus a side-by-side of what the same home could bring on the open market, so you can compare with no pressure.`,
    "",
    `Call ${homeownerBrand.phone}`,
    "",
    "Mike Roland",
    "",
    `${homeownerBrand.legalName} · ${footerAddress()}`,
    "Equal Housing Opportunity.",
  ].join("\n");
}

/**
 * Master send switch. Homeowner email stays off until someone deliberately sets
 * HOMEOWNER_EMAIL_ENABLED="true" in the environment.
 *
 * Why an explicit opt-in rather than just relying on the Resend keys being
 * absent: the links in these emails point at HOMEOWNER_BASE_URL
 * (home.therolandteam.com), and if that host is not yet pointed at this app,
 * every button and the CAN-SPAM unsubscribe link in a delivered email is dead.
 * Provisioning Resend should not be what starts the sending. Going live should
 * wait until the domain resolves and the loop has been verified end to end.
 */
function sendingEnabled(): boolean {
  return process.env.HOMEOWNER_EMAIL_ENABLED === "true";
}

const DISABLED = {
  sent: false,
  reason: "sending disabled (HOMEOWNER_EMAIL_ENABLED is not \"true\")",
} as const;

/** Count a successful send toward the backlog bounce/complaint window. Never throws. */
function noteSent(): void {
  try {
    void homeownerStore().recordEmailSignal("sent").catch(() => {});
  } catch {
    // a stats hiccup must not fail a send that already went out
  }
}

/**
 * The one gate every homeowner send passes through. Returns null when the send
 * may proceed, or the {sent:false, reason} to hand straight back to the caller.
 *
 * It checks the master switch, the CAN-SPAM postal address, and (in
 * production) a persistent store. A commercial email without a physical postal
 * address is not a send we are allowed to make, so a missing address stops the
 * send rather than quietly dropping a line from the footer; and mailing anyone
 * without a database means the next unsubscribe, bounce or complaint we take
 * does not outlive the instance that took it. Centralised here rather than per sender
 * for the reason in this file's header: two of the three senders fire from live
 * public funnels, not just the cron, so the mailer is the only choke point that
 * catches all of them.
 */
export function sendBlock(): { sent: false; reason: string } | null {
  if (!sendingEnabled()) return DISABLED;
  const noPostalAddress = postalAddressBlock();
  if (noPostalAddress) return { sent: false, reason: noPostalAddress };
  const noPersistence = persistenceBlock();
  if (noPersistence) return { sent: false, reason: noPersistence };
  return null;
}

export async function sendWelcomeEmail(
  h: Homeowner,
  opts: { reason?: "requested" | "seller-lead" } = {}
): Promise<{ sent: boolean; reason?: string }> {
  const blocked = sendBlock();
  if (blocked) return blocked;
  const key = process.env.RESEND_API_KEY;
  const from = homeownerFrom();
  if (!key || !from) return { sent: false, reason: "email not configured" };
  if (!h.email) return { sent: false, reason: "missing email" };
  try {
    const resend = new Resend(key);
    const { error } = await resend.emails.send({
      from,
      to: h.email,
      subject: welcomeEmailSubject(h),
      html: welcomeHtml(h, opts.reason),
      text: welcomeText(h, opts.reason),
      replyTo: homeownerBrand.email,
      headers: listUnsubscribeHeaders(h.token),
      tags: resendEmailKindTags("home-value"),
    });
    if (error) return { sent: false, reason: errMsg(error) };
    noteSent();
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: errMsg(e) };
  }
}

export async function sendCashOfferEmail(to: {
  email: string;
  firstName?: string;
  address?: string;
}): Promise<{ sent: boolean; reason?: string }> {
  const blocked = sendBlock();
  if (blocked) return blocked;
  const key = process.env.RESEND_API_KEY;
  const from = homeownerFrom();
  if (!key || !from) return { sent: false, reason: "email not configured" };
  if (!to.email) return { sent: false, reason: "missing email" };
  const html = `
  <div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1c1c1c;">
    <div style="padding:20px 0;text-align:center;font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#8a6d2b;font-weight:600;">
      ${homeownerBrand.name}
    </div>
    <div style="background:#fff;border:1px solid #e7e3db;border-radius:14px;padding:28px;">
      <p style="margin:0 0 10px;font-size:19px;font-weight:600;">Got your cash-offer request${to.firstName ? `, ${to.firstName}` : ""}</p>
      <p style="margin:0 0 12px;font-size:15px;color:#3a3a3a;">
        Thanks for reaching out${to.address ? ` about <strong>${to.address}</strong>` : ""}. It's Mike. I'll
        review your home and get back to you shortly with your cash-offer options, plus a side-by-side of what the
        same home could bring on the open market, so you can compare with no pressure.
      </p>
      <a href="tel:${homeownerBrand.phone}" style="display:inline-block;margin-top:8px;background:#8a6d2b;color:#fff;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:600;font-size:15px;">
        Call ${homeownerBrand.phone}
      </a>
      <p style="margin:16px 0 0;font-size:14px;color:#3a3a3a;">Mike Roland</p>
    </div>
    <div style="padding:16px 8px;text-align:center;font-size:11px;color:#9a9a9a;line-height:1.6;">
      ${homeownerBrand.legalName} · ${footerAddress()}<br/>
      Equal Housing Opportunity.
    </div>
  </div>`;
  try {
    const resend = new Resend(key);
    const { error } = await resend.emails.send({
      from,
      to: to.email,
      subject: "Your cash-offer request, next steps",
      html,
      text: cashOfferText(to),
      replyTo: homeownerBrand.email,
      headers: listUnsubscribeMailtoHeaders(),
      tags: resendEmailKindTags("cash-offer"),
    });
    if (error) return { sent: false, reason: errMsg(error) };
    noteSent();
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: errMsg(e) };
  }
}

export async function sendValueEmail(h: Homeowner): Promise<{ sent: boolean; reason?: string }> {
  const blocked = sendBlock();
  if (blocked) return blocked;
  const key = process.env.RESEND_API_KEY;
  const from = homeownerFrom(); // single env var: HOMEOWNER_FROM_EMAIL
  if (!key || !from) return { sent: false, reason: "email not configured" };
  if (!h.email || !latestEstimate(h)) return { sent: false, reason: "missing email or estimate" };
  const subject = valueEmailSubject(h);
  try {
    const resend = new Resend(key);
    const { error } = await resend.emails.send({
      from,
      to: h.email,
      subject,
      html: html(h),
      text: valueText(h),
      replyTo: homeownerBrand.email,
      headers: listUnsubscribeHeaders(h.token),
      tags: resendEmailKindTags("home-value"),
    });
    if (error) return { sent: false, reason: errMsg(error) };
    noteSent();
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: errMsg(e) };
  }
}
