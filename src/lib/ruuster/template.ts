/**
 * HTML + plain-text Ruuster v1 email, matching the approved mockup.
 *
 * Every outbound link is a signed click URL. The postal address comes from
 * env and is required before a live send; a preview may show a placeholder.
 */
import type { SearchCriteria } from "./criteria";
import { formatPrice, subjectFor, type PickedListing } from "./listings";
import {
  idxDisclaimer,
  postalForFooter,
  RUUSTER_LEGAL_NAME,
  RUUSTER_LICENSE,
} from "./brand";
import type { SenderIdentity } from "./sender";

export type TemplateLinks = {
  listing: (item: PickedListing) => string;
  search: string;
  seller: string;
  pause: string;
  unsubscribe: string;
};

export type RenderedEmail = {
  subject: string;
  html: string;
  text: string;
};

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function bathsLabel(baths: number): string {
  return Number.isInteger(baths) ? String(baths) : baths.toFixed(1).replace(/\.0$/, "");
}

function cityPhrase(criteria: SearchCriteria): string {
  if (criteria.cities.length === 1) return criteria.cities[0];
  if (criteria.cities.length === 2) return `${criteria.cities[0]} and ${criteria.cities[1]}`;
  return "Las Vegas and Henderson";
}

function opener(criteria: SearchCriteria): string {
  const place = cityPhrase(criteria);
  return `A few ${place} homes just hit the market or dropped in price that caught my eye. Take a look — if you want me to adjust your price range or neighborhoods, just hit reply and let me know.`;
}

function searchLabel(criteria: SearchCriteria): string {
  if (criteria.cities.length === 1) return `See all matching ${criteria.cities[0]} homes`;
  return "See all matching homes";
}

function headerTag(criteria: SearchCriteria): string {
  if (criteria.cities.length === 1) return `${criteria.cities[0]} Home Picks`;
  return "Home Picks";
}

function cardHtml(item: PickedListing, href: string): string {
  const listing = item.listing;
  const photo = listing.photos[0]
    ? `<img src="${esc(listing.photos[0])}" alt="" width="220" height="148" style="display:block;width:220px;height:148px;object-fit:cover;border:0;border-radius:10px 0 0 10px;" />`
    : `<div style="width:220px;height:148px;background:#d9d3c7;border-radius:10px 0 0 10px;"></div>`;
  const badge = item.badge
    ? `<div style="position:absolute;left:10px;top:10px;background:${item.badge.kind === "drop" ? "#c2413b" : "#1f2937"};color:#fff;font-size:11px;font-weight:700;padding:4px 8px;border-radius:6px;">${esc(item.badge.label)}</div>`
    : "";
  const address = `${listing.address.line1}, ${listing.address.city}, ${listing.address.state} ${listing.address.postalCode}`.trim();
  return `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e7e3db;border-radius:12px;margin:0 0 14px;overflow:hidden;">
      <tr>
        <td width="220" valign="top" style="position:relative;background:#d9d3c7;">
          <a href="${esc(href)}" style="text-decoration:none;">${photo}</a>
          ${badge}
        </td>
        <td valign="top" style="padding:14px 16px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
            <tr>
              <td style="font-size:22px;font-weight:700;color:#111827;">${esc(formatPrice(listing.listPrice))}</td>
              <td align="right" style="font-size:13px;color:#6b7280;">${esc(item.neighborhood)}${item.neighborhood && listing.address.city && item.neighborhood !== listing.address.city ? `, ${esc(listing.address.city)}` : ""}</td>
            </tr>
          </table>
          <div style="margin-top:6px;font-size:14px;color:#374151;">${listing.beds} bd · ${esc(bathsLabel(listing.baths))} ba · ${listing.sqft.toLocaleString("en-US")} sq ft</div>
          <div style="margin-top:4px;font-size:13px;color:#6b7280;">${esc(address)}</div>
          <div style="margin-top:12px;"><a href="${esc(href)}" style="color:#2563eb;font-size:14px;font-weight:600;text-decoration:none;">View photos &amp; details on therolandteam.com →</a></div>
        </td>
      </tr>
    </table>`;
}

export function renderRuusterEmail(args: {
  firstName?: string;
  listings: readonly PickedListing[];
  criteria: SearchCriteria;
  sender: SenderIdentity;
  links: TemplateLinks;
  env?: NodeJS.ProcessEnv;
}): RenderedEmail {
  const env = args.env ?? process.env;
  const first = (args.firstName ?? "").trim() || "there";
  const subject = subjectFor(args.listings);
  const postal = postalForFooter(env) || "[POSTAL ADDRESS NOT SET]";
  const disclaimer = idxDisclaimer(env);
  const cards = args.listings.map((item) => cardHtml(item, args.links.listing(item))).join("");
  const html = `<!doctype html>
<html lang="en"><body style="margin:0;background:#eef1f6;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111827;">
  <div style="max-width:640px;margin:24px auto;background:#fff;border-radius:16px;padding:28px 28px 20px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
      <tr>
        <td>
          <div style="font-size:22px;font-weight:700;">The Roland Team</div>
          <div style="font-size:13px;color:#6b7280;">LPT Realty · Henderson &amp; Las Vegas</div>
        </td>
        <td align="right" valign="top">
          <span style="display:inline-block;background:#eef2ff;color:#3730a3;font-size:12px;font-weight:600;padding:6px 10px;border-radius:999px;">${esc(headerTag(args.criteria))}</span>
        </td>
      </tr>
    </table>
    <p style="margin:22px 0 12px;font-size:16px;">Hi ${esc(first)},</p>
    <p style="margin:0 0 20px;font-size:15px;line-height:1.5;color:#374151;">${esc(opener(args.criteria))}</p>
    ${cards}
    <div style="text-align:center;margin:22px 0 8px;">
      <a href="${esc(args.links.search)}" style="display:inline-block;background:#111827;color:#fff;text-decoration:none;padding:14px 22px;border-radius:10px;font-weight:700;font-size:15px;">${esc(searchLabel(args.criteria))}</a>
    </div>
    <p style="text-align:center;margin:8px 0 18px;font-size:12px;color:#6b7280;">Opens live search on therolandteam.com · Save your search for instant alerts</p>
    <div style="background:#f8fafc;border-radius:10px;padding:12px 14px;font-size:13px;color:#374151;">
      Plans changed? <a href="${esc(args.links.seller)}" style="color:#2563eb;font-weight:600;text-decoration:none;">Thinking about selling? Check your home value</a>
      → <a href="${esc(args.links.pause)}" style="color:#2563eb;text-decoration:none;">Not looking right now (pause alerts)</a>
    </div>
    <div style="margin-top:22px;">
      <div style="font-weight:700;">${esc(args.sender.signatureName)}</div>
      <div style="font-size:13px;color:#4b5563;">${esc(RUUSTER_LEGAL_NAME)}</div>
      <div style="font-size:13px;color:#4b5563;">${esc(RUUSTER_LICENSE)}</div>
    </div>
    <div style="margin-top:18px;padding-top:12px;border-top:1px solid #e5e7eb;font-size:11px;line-height:1.45;color:#9ca3af;">
      ${esc(disclaimer)}<br/>
      ${esc(postal)} · <a href="${esc(args.links.unsubscribe)}" style="color:#6b7280;">Unsubscribe</a> · <a href="${esc(args.links.pause)}" style="color:#6b7280;">Manage alert frequency</a>
    </div>
  </div>
</body></html>`;

  const textLines = [
    `Hi ${first},`,
    "",
    opener(args.criteria),
    "",
    ...args.listings.flatMap((item) => {
      const listing = item.listing;
      return [
        `${formatPrice(listing.listPrice)} · ${listing.beds} bd · ${bathsLabel(listing.baths)} ba · ${listing.sqft.toLocaleString("en-US")} sq ft`,
        `${listing.address.line1}, ${listing.address.city}, ${listing.address.state} ${listing.address.postalCode}`,
        item.badge ? item.badge.label : "",
        args.links.listing(item),
        "",
      ];
    }),
    searchLabel(args.criteria),
    args.links.search,
    "",
    `Thinking about selling? Check your home value: ${args.links.seller}`,
    `Not looking right now (pause alerts): ${args.links.pause}`,
    "",
    args.sender.signatureName,
    RUUSTER_LEGAL_NAME,
    RUUSTER_LICENSE,
    "",
    disclaimer,
    postal,
    `Unsubscribe: ${args.links.unsubscribe}`,
  ].filter((line, index, all) => line !== "" || all[index - 1] !== "");

  return { subject, html, text: textLines.join("\n") };
}
