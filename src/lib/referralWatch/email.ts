/**
 * Referral Watch block inside the Segment Watch daily email.
 *
 * Ingested findings come first. Listing-side MLS name matches, when the auto
 * flag is on, are a smaller secondary list. That list is labeled "MLS name
 * match" and is never described as a company lead that was not paid out.
 */
import type { LegacyNameMatch, MlsListingMatch } from "./model";

export type IngestedEmailRow = {
  agentName: string;
  address: string;
  city: string;
  zip: string;
  closeDate: string;
  clientName: string;
  fubPersonId: string;
  fubName: string;
  fubSource: string;
  confidence: string;
  side: string;
};

const esc = (value: string) =>
  (value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

export function fubPersonUrl(personId: string, subdomain = "therolandteam1"): string {
  const sub = (subdomain || "therolandteam1").trim() || "therolandteam1";
  return `https://${sub}.followupboss.com/2/people/view/${encodeURIComponent(personId)}`;
}

function sideLabel(side: string): string {
  if (side === "buy") return "Buy side";
  if (side === "list") return "List side";
  if (side === "both") return "List and buy";
  return "";
}

export function renderReferralWatchBlock(input: {
  href: string;
  /** Kept for callers. The printed number is the rows below, so it cannot drift. */
  cardCount: number;
  openCount: number;
  ingested: IngestedEmailRow[];
  mlsListing: MlsListingMatch[];
  legacyNameMatches?: LegacyNameMatch[];
  fubSubdomain?: string;
}): string {
  const legacy = input.legacyNameMatches ?? [];
  const count = input.ingested.length + input.mlsListing.length + legacy.length;
  const card = `
    <a href="${esc(input.href)}" style="display:block;text-decoration:none;background:#fafafb;border:1px solid #d5d8de;border-radius:8px;padding:16px;margin-top:12px;">
      <div style="font-size:15px;font-weight:600;color:#3f3d56;">⚠️ Referral watch — former teammate on your DB deal</div>
      <div style="font-size:28px;font-weight:600;color:${count > 0 ? "#8a6d2b" : "#9aa0a6"};margin-top:2px;">${count} new</div>
      <div style="font-size:13px;color:#6a6f76;margin-top:4px;">${input.openCount} still open</div>
    </a>`;

  const empty =
    count === 0
      ? `<div style="font-size:13px;color:#6a6f76;margin:8px 4px 0;">No new referral findings since the last email.</div>`
      : "";
  const ingestedTable = renderIngestedTable(input.ingested, input.fubSubdomain);
  const mls = renderMlsList(input.mlsListing);
  const names = renderLegacyList(legacy);
  return card + empty + ingestedTable + names + mls;
}

function renderIngestedTable(rows: IngestedEmailRow[], subdomain?: string): string {
  if (rows.length === 0) return "";
  const head = ["Agent", "Property", "Close", "Client on title", "FUB contact", "Lead source", "Confidence"]
    .map(
      (label) =>
        `<th style="text-align:left;font-size:11px;letter-spacing:0.04em;text-transform:uppercase;color:#6a6f76;padding:6px 8px;border-bottom:1px solid #d5d8de;">${label}</th>`,
    )
    .join("");
  const body = rows
    .map((row) => {
      const place = [row.city, row.zip].filter(Boolean).join(", ");
      const side = sideLabel(row.side);
      const fub = row.fubPersonId
        ? `<a href="${esc(fubPersonUrl(row.fubPersonId, subdomain))}" style="color:#8a6d2b;text-decoration:none;">${esc(
            row.fubName || `FUB ${row.fubPersonId}`,
          )}</a>`
        : "—";
      return `<tr>
        <td style="padding:8px;border-bottom:1px solid #eceef1;font-size:13px;color:#3f3d56;vertical-align:top;">${esc(row.agentName)}${side ? `<div style="color:#6a6f76;font-size:12px;">${esc(side)}</div>` : ""}</td>
        <td style="padding:8px;border-bottom:1px solid #eceef1;font-size:13px;color:#3f3d56;vertical-align:top;">${esc(row.address || "—")}${place ? `<div style="color:#6a6f76;font-size:12px;">${esc(place)}</div>` : ""}</td>
        <td style="padding:8px;border-bottom:1px solid #eceef1;font-size:13px;color:#3f3d56;vertical-align:top;">${esc(row.closeDate || "—")}</td>
        <td style="padding:8px;border-bottom:1px solid #eceef1;font-size:13px;color:#3f3d56;vertical-align:top;">${esc(row.clientName || "—")}</td>
        <td style="padding:8px;border-bottom:1px solid #eceef1;font-size:13px;vertical-align:top;">${fub}</td>
        <td style="padding:8px;border-bottom:1px solid #eceef1;font-size:13px;color:#3f3d56;vertical-align:top;">${esc(row.fubSource || "—")}</td>
        <td style="padding:8px;border-bottom:1px solid #eceef1;font-size:13px;color:#3f3d56;vertical-align:top;">${esc(row.confidence || "—")}</td>
      </tr>`;
    })
    .join("");
  return `
    <div style="font-size:13px;font-weight:600;color:#3f3d56;margin:14px 4px 4px;">Referral findings</div>
    <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
      <thead><tr>${head}</tr></thead>
      <tbody>${body}</tbody>
    </table>`;
}

function renderLegacyList(rows: LegacyNameMatch[]): string {
  if (rows.length === 0) return "";
  const items = rows
    .map((row) => {
      const place = [row.city, row.zip].filter(Boolean).join(", ");
      return `<li style="margin:0 0 8px;font-size:13px;color:#3f3d56;">
        <span style="font-weight:600;">${esc(row.agentName)}</span>
        — ${esc(row.address || "Address unavailable")}${place ? `, ${esc(place)}` : ""}
        ${row.closeDate ? ` · closed ${esc(row.closeDate)}` : ""}
        <div style="color:#6a6f76;">List-agent name match</div>
      </li>`;
    })
    .join("");
  return `
    <div style="margin-top:14px;padding:12px 14px;background:#fafafb;border:1px solid #eceef1;border-radius:8px;">
      <div style="font-size:13px;font-weight:600;color:#3f3d56;">Also on a new database deal</div>
      <ul style="margin:8px 0 0;padding-left:18px;">${items}</ul>
    </div>`;
}

function renderMlsList(rows: MlsListingMatch[]): string {
  if (rows.length === 0) return "";
  const items = rows
    .map((row) => {
      const place = [row.city, row.zip].filter(Boolean).join(", ");
      return `<li style="margin:0 0 8px;font-size:13px;color:#3f3d56;">
        <span style="font-weight:600;">${esc(row.agentName)}</span>
        — ${esc(row.address || "Address unavailable")}${place ? `, ${esc(place)}` : ""}
        ${row.closeDate ? ` · closed ${esc(row.closeDate)}` : ""}
        <div style="color:#6a6f76;">MLS name match</div>
      </li>`;
    })
    .join("");
  return `
    <div style="margin-top:14px;padding:12px 14px;background:#fafafb;border:1px solid #eceef1;border-radius:8px;">
      <div style="font-size:13px;font-weight:600;color:#3f3d56;">Also seen in MLS (listing side)</div>
      <ul style="margin:8px 0 0;padding-left:18px;">${items}</ul>
    </div>`;
}
