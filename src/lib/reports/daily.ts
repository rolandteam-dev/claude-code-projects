/**
 * Daily internal reports — our in-house replacement for Fello's "Property
 * Intelligence Summary" and "(Segment Watch) Daily Summary" emails.
 *
 *  - Property Intelligence: homes IN your database newly LISTED or SOLD.
 *  - Segment Watch: a one-line count per segment of what's NEW since the last
 *    report (high-intent sellers, new expireds / closings / listings in your
 *    database, and the Referral Watch).
 *
 * MLS sold/expired data lags, so we pull a WIDE look-back window and report only
 * items we haven't reported before (see seen.ts) — "new since yesterday" the way
 * Fello counts "N new contacts", instead of a tight sold-date window that misses
 * everything. READ-ONLY data gathering (MLS + local store). Sends via Resend.
 */
import { Resend } from "resend";
import { homeownerBrand, homeownerFrom } from "@/lib/homeowners/brand";
import { resendEmailKindTags } from "@/lib/email/clickKind";
import { databaseClosings, databaseNewListings, type IntelMatch } from "@/lib/idx/closings";
import { expiredMatches, type ExpiredMatch } from "@/lib/idx/expired";
import { loadHomeownerMatchIndex } from "@/lib/idx/homeownerMatch";
import { loadFormerMatcher } from "@/lib/idx/referral";
import { renderReferralWatchBlock } from "@/lib/referralWatch/email";
import { buildReferralReport, autoReferralEnabled, type ReferralReport } from "@/lib/referralWatch/report";
import { listAlertPropertyRefs, listOpenAlerts } from "@/lib/referralWatch/store";
import { ensureDepartureSeed, formerRoster } from "@/lib/team/roster";
import { emptyFelloStats, type FelloPullStats } from "./felloIntent";
import { loadHighIntent, renderHighIntentBlock, type HighIntentPerson } from "./highIntent";
import { filterNew } from "./seen";
import { adminEmailUrl } from "./adminLink";

type Matcher = (name: string) => string | null;

const money = (n: number) =>
  n > 0 ? n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }) : "—";

const today = () =>
  new Date().toLocaleDateString("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric", year: "numeric" });

function fubLink(fubPersonId?: string): string | null {
  if (!fubPersonId) return null;
  const sub = (process.env.FUB_ACCOUNT_SUBDOMAIN || "therolandteam1").trim();
  return `https://${sub}.followupboss.com/2/people/view/${encodeURIComponent(fubPersonId)}`;
}

const adminBase = () => homeownerBrand.baseUrl.replace(/\/$/, "");
const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// ---------------------------------------------------------------- gather (once, deduped)

type RawCounts = { listings: number; solds: number; expired: number };

export type DailyData = {
  lookbackDays: number;
  newListings: IntelMatch[];
  newSolds: IntelMatch[];
  newExpired: ExpiredMatch[];
  highIntent: HighIntentPerson[];
  fello: FelloPullStats;
  matchFormer: Matcher;
  referral: ReferralReport;
  /** diagnostics: how many each MLS query returned, and how many matched the DB */
  pulled: RawCounts;
  matched: RawCounts;
  /** MLS query failures (status + body snippet). Empty when every page succeeded. */
  warnings: string[];
};

/**
 * The departure roster seed rewrites `updated_at` on every former teammate.
 * A dry run must not do that. Live sends still seed, and a seed failure does
 * not block the report.
 */
export async function seedRosterForReport(
  dryRun: boolean,
  seed: () => Promise<unknown> = ensureDepartureSeed,
): Promise<void> {
  if (dryRun) return;
  try {
    await seed();
  } catch {
    // The report still sends if the roster seed cannot reach Postgres.
  }
}

/**
 * Pull a wide window, match to the database, then keep only items not reported
 * before (unless dryRun). Shared by both emails so an item is deduped once.
 */
export async function gatherDailyData(lookbackDays: number, dryRun = false): Promise<DailyData> {
  await seedRosterForReport(dryRun);
  const index = await loadHomeownerMatchIndex();
  let fello = emptyFelloStats();
  const [listings, solds, expired, matchFormer, alerts, propertyRefs, roster, highIntent] = await Promise.all([
    databaseNewListings(lookbackDays, index),
    databaseClosings(lookbackDays, index),
    expiredMatches(lookbackDays, index),
    loadFormerMatcher(),
    listOpenAlerts().catch(() => []),
    listAlertPropertyRefs().catch(() => []),
    formerRoster().catch(() => []),
    loadHighIntent({
      lookbackDays,
      dryRun,
      onFello: (stats) => {
        fello = stats;
      },
    }).catch(() => [] as HighIntentPerson[]),
  ]);
  const [newListings, newSolds, newExpired] = await Promise.all([
    filterNew("listed", listings.ok ? listings.matched : [], { dryRun }),
    filterNew("sold", solds.ok ? solds.matched : [], { dryRun }),
    filterNew("expired", expired.ok ? expired.matched : [], { dryRun }),
  ]);
  return {
    lookbackDays,
    newListings,
    newSolds,
    newExpired,
    highIntent,
    fello,
    matchFormer,
    referral: buildReferralReport({
      autoEnabled: autoReferralEnabled(),
      alerts,
      propertyRefs,
      solds: newSolds.map((m) => ({
        mlsNumber: m.mlsNumber,
        address: m.address,
        city: m.city,
        zip: m.zip,
        closeDate: m.date,
        contractDate: m.contractDate,
        listAgent: m.listAgent,
        buyerAgent: m.buyerAgent,
      })),
      listings: newListings.map((m) => ({
        mlsNumber: m.mlsNumber,
        address: m.address,
        listAgent: m.listAgent,
      })),
      matchName: matchFormer,
      roster,
    }),
    pulled: {
      listings: listings.ok ? listings.pulled : 0,
      solds: solds.ok ? solds.pulled : 0,
      expired: expired.ok ? expired.pulled : 0,
    },
    matched: {
      listings: listings.ok ? listings.matched.length : 0,
      solds: solds.ok ? solds.matched.length : 0,
      expired: expired.ok ? expired.matched.length : 0,
    },
    warnings: [
      ...(listings.ok ? listings.warnings : [`listings: ${listings.reason}${listings.detail ? ` ${listings.detail}` : ""}`]),
      ...(solds.ok ? solds.warnings : [`solds: ${solds.reason}${solds.detail ? ` ${solds.detail}` : ""}`]),
      ...(expired.ok ? expired.warnings : [`expired: ${expired.reason}${expired.detail ? ` ${expired.detail}` : ""}`]),
    ],
  };
}

// ---------------------------------------------------------------- Property Intelligence

function intelBlock(title: string, rows: IntelMatch[], matchFormer: Matcher): string {
  const total = rows.reduce((s, r) => s + (r.price || 0), 0);
  const items = rows
    .map((m) => {
      const name = [m.contact.firstName, m.contact.lastName].filter(Boolean).join(" ") || "Unnamed contact";
      const link = fubLink(m.contact.fubPersonId) || `${adminBase()}/dashboard/${m.contact.token}`;
      const place = [m.city, m.zip].filter(Boolean).join(", ");
      const former = matchFormer(m.listAgent);
      return `
        <tr><td style="padding:10px 0;border-bottom:1px solid #eceef1;">
          <a href="${link}" style="font-size:15px;font-weight:600;color:#8a6d2b;text-decoration:none;">${esc(
            m.address || "Address unavailable",
          )}</a>
          <div style="font-size:13px;color:#6a6f76;margin-top:2px;">
            ${m.status} (MLS) · ${money(m.price)}${m.listAgent ? ` · ${esc(m.listAgent)} (listing)` : ""}${m.buyerAgent ? ` · ${esc(m.buyerAgent)} (buyer)` : ""}
          </div>
          ${former ? `<div style="font-size:13px;font-weight:600;color:#b4433a;margin-top:1px;">⚠️ Former teammate (${esc(former)}) — possible referral</div>` : ""}
          <div style="font-size:13px;color:#6a6f76;margin-top:1px;">${esc(name)}${place ? ` · ${esc(place)}` : ""}</div>
        </td></tr>`;
    })
    .join("");
  return `
    <div style="background:#fafafb;border:1px solid #d5d8de;border-radius:8px;padding:16px;margin-top:16px;">
      <div style="font-size:15px;font-weight:600;color:#3f3d56;">${title}: ${rows.length}</div>
      <div style="font-size:30px;font-weight:600;color:#3f3d56;line-height:1.1;margin-top:2px;">${money(total)}</div>
      ${rows.length ? `<table width="100%" cellpadding="0" cellspacing="0" style="margin-top:8px;">${items}</table>` : `<div style="font-size:13px;color:#6a6f76;margin-top:8px;">Nothing new since the last report.</div>`}
    </div>`;
}

export function renderPropertyIntelEmail(d: DailyData): string {
  return shell(
    "Property Intelligence Summary",
    "Homes in your database newly listed and sold · new since the last report",
    intelBlock("Recent Listings", d.newListings, d.matchFormer) + intelBlock("Recent Solds", d.newSolds, d.matchFormer),
  );
}

// ---------------------------------------------------------------- Segment Watch

type NamedRow = {
  address: string;
  city?: string;
  zip?: string;
  contact: { firstName: string; lastName: string; token: string; fubPersonId?: string };
};

function contactLines(rows: NamedRow[]): string {
  if (!rows.length) return "";
  return rows
    .map((m) => {
      const name = [m.contact.firstName, m.contact.lastName].filter(Boolean).join(" ") || "Unnamed contact";
      const link = fubLink(m.contact.fubPersonId) || `${adminBase()}/dashboard/${encodeURIComponent(m.contact.token)}`;
      const place = [m.address, [m.city, m.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
      return `<div style="font-size:13px;margin-top:6px;"><a href="${esc(link)}" style="color:#8a6d2b;font-weight:600;text-decoration:none;">${esc(name)}</a>${place ? `<span style="color:#6a6f76;"> · ${esc(place)}</span>` : ""}</div>`;
    })
    .join("");
}

export function renderSegmentWatchEmail(d: DailyData): string {
  const base = adminBase();
  const sub = (process.env.FUB_ACCOUNT_SUBDOMAIN || "therolandteam1").trim();
  const referral = renderReferralWatchBlock({
    href: adminEmailUrl(base, "/admin/referral-watch"),
    cardCount: d.referral.cardCount,
    openCount: d.referral.openCount,
    ingested: d.referral.ingested,
    mlsListing: d.referral.mlsListing,
    legacyNameMatches: d.referral.legacyNameMatches,
    fubSubdomain: sub,
  });
  const highIntent = renderHighIntentBlock(d.highIntent ?? [], {
    href: adminEmailUrl(base, "/admin/high-intent"),
    fubSubdomain: sub,
  });
  const segments: { label: string; count: number; href: string; rows: NamedRow[] }[] = [
    { label: "Expired sellers (in your database)", count: d.newExpired.length, href: adminEmailUrl(base, "/admin/expireds"), rows: d.newExpired },
    { label: "Closings (your database)", count: d.newSolds.length, href: adminEmailUrl(base, "/admin/closings"), rows: d.newSolds },
    { label: "Newly listed (your database)", count: d.newListings.length, href: adminEmailUrl(base, "/admin/listings"), rows: d.newListings },
  ];
  const rows = segments
    .map(
      (s) => `
      <div style="background:#fafafb;border:1px solid #d5d8de;border-radius:8px;padding:16px;margin-top:12px;">
        <a href="${s.href}" style="display:block;text-decoration:none;">
          <div style="font-size:15px;font-weight:600;color:#3f3d56;">${esc(s.label)}</div>
          <div style="font-size:28px;font-weight:600;color:${s.count > 0 ? "#8a6d2b" : "#9aa0a6"};margin-top:2px;">${s.count} new</div>
        </a>
        ${contactLines(s.rows)}
      </div>`,
    )
    .join("");
  return shell(
    "Segment Watch — Daily Summary",
    "What's new in each segment since the last report",
    referral + highIntent + rows,
  );
}

/** Totals for an admin dry-run preview (no send). */
export function dailyCounts(d: DailyData) {
  return {
    lookbackDays: d.lookbackDays,
    newListings: d.newListings.length,
    newSolds: d.newSolds.length,
    newExpired: d.newExpired.length,
    highIntentSellers: d.highIntent?.length ?? 0,
    felloPulled: d.fello?.pulled ?? 0,
    felloMatched: d.fello?.matched ?? 0,
    felloInserted: d.fello?.inserted ?? 0,
    referralWatch: d.referral.cardCount,
    referralIngestedNew: d.referral.ingested.length,
    referralOpen: d.referral.openCount,
    referralMlsListing: d.referral.mlsListing.length,
    referralAuto: d.referral.autoEnabled,
    // Diagnostics: raw rows the MLS returned vs. how many matched the database,
    // before dedup. Lets a dry-run tell "feed returned nothing" (pulled 0) apart
    // from "nothing in the DB overlapped" (pulled > 0, matched 0).
    pulled: d.pulled,
    matched: d.matched,
    warnings: d.warnings ?? [],
  };
}

/** One log line per section for the scheduled (and manual) run. */
export function logDailyReportCounts(mode: string, d: DailyData): void {
  console.log(
    `[daily-reports] ${mode} pulled listings=${d.pulled.listings} solds=${d.pulled.solds} expired=${d.pulled.expired} matched listings=${d.matched.listings} solds=${d.matched.solds} expired=${d.matched.expired} new listings=${d.newListings.length} solds=${d.newSolds.length} expired=${d.newExpired.length} highIntent=${d.highIntent?.length ?? 0} fello pulled=${d.fello?.pulled ?? 0} matched=${d.fello?.matched ?? 0} inserted=${d.fello?.inserted ?? 0} referral=${d.referral.cardCount}`,
  );
  for (const warning of d.warnings ?? []) console.error(`[daily-reports] ${warning}`);
}

// ---------------------------------------------------------------- shell + send

function shell(title: string, subtitle: string, inner: string): string {
  return `<!doctype html><html><body style="margin:0;padding:0;background:#f0f0f0;">
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#f0f0f0;"><tr><td align="center" style="padding:24px 12px;">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:10px;overflow:hidden;max-width:600px;width:100%;">
        <tr><td style="height:4px;background:#8a6d2b;"></td></tr>
        <tr><td style="padding:28px 30px 0;">
          <div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#8a6d2b;font-family:Arial,sans-serif;">The Roland Team</div>
          <div style="font-size:26px;font-weight:700;color:#3f3d56;font-family:Arial,sans-serif;margin-top:6px;">${esc(title)}</div>
          <div style="font-size:14px;color:#656478;font-family:Arial,sans-serif;margin-top:4px;">${esc(subtitle)} · ${today()}</div>
        </td></tr>
        <tr><td style="padding:8px 30px 28px;font-family:Arial,sans-serif;">${inner}</td></tr>
        <tr><td style="padding:0 30px 28px;font-size:12px;color:#9aa0a6;font-family:Arial,sans-serif;">
          Internal report from the Roland Team homeowner engine. Reply to adjust.
        </td></tr>
      </table>
    </td></tr></table>
  </body></html>`;
}

function recipients(): string[] {
  const raw = (process.env.REPORTS_EMAIL_TO || process.env.AGENT_ALERT_TO || homeownerBrand.email || "").trim();
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function sendReportEmail(
  subject: string,
  html: string,
): Promise<{ sent: boolean; reason?: string; to?: string[] }> {
  const key = process.env.RESEND_API_KEY;
  const from = homeownerFrom();
  const to = recipients();
  if (!key) return { sent: false, reason: "email not configured (RESEND_API_KEY)" };
  if (!to.length) return { sent: false, reason: "no recipient (set REPORTS_EMAIL_TO)" };
  // Plain-text alternative so the internal report isn't HTML-only either.
  const text = html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  try {
    const resend = new Resend(key);
    const { error } = await resend.emails.send({
      from,
      to,
      subject,
      html,
      text,
      replyTo: homeownerBrand.email,
      tags: resendEmailKindTags("internal"),
    });
    if (error) return { sent: false, reason: String((error as { message?: string })?.message ?? error) };
    return { sent: true, to };
  } catch (e) {
    return { sent: false, reason: String(e) };
  }
}
