# Referral Watch ingest

The Segment Watch daily email has a **Referral watch** section. An external audit (the former-agent production check) is the source of truth for both buy-side and list-side findings. It posts them here. The homeowner engine stores them and prints the new ones in that morning's email.

A second, smaller list can show listing-side MLS name matches. That list is off until `REFERRAL_WATCH_AUTO_ENABLED` is exactly `"true"`. It is not a company-lead conclusion. The phrase "company lead not paid out" is never used for an MLS name match. Only an ingested finding, with the confidence the sender supplied, is that kind of result.

## When it has to arrive

The Segment Watch cron is `30 13 * * *` UTC (`/api/cron/daily-reports`). That is **5:30 AM Pacific Standard Time** and **6:30 AM Pacific Daylight Time**. A finding posted after that run waits until the next morning. Post before 5:30 AM Pacific.

`emailed_at` is set only after that email sends successfully. A dry run does not stamp it. Paying or dismissing a row keeps it out of every later email. Reposting the same deal updates the row and does not clear `emailed_at`, so an already-sent open finding is not mailed again.

## Auth

```
Authorization: Bearer $REFERRAL_WATCH_INGEST_TOKEN
```

If `REFERRAL_WATCH_INGEST_TOKEN` is unset, **every** request is rejected with `503` and `{ "ok": false, "error": "ingest token not configured" }`. A wrong or missing bearer token is `401`.

## POST /api/referral-watch/alerts

One object, or an array of up to 100. `{ "alerts": [ ... ] }` is accepted too.

The row is upserted. The key is `mls:<mlsId>` when `mlsId` is present, otherwise the normalized street plus `closeDate` (`addr:<street>|<YYYY-MM-DD>`). Send the MLS id on every later update for that deal. Without an MLS id, `address` and `closeDate` are required.

`paid` and `dismissed` are terminal. A later post with `status: "open"` does not reopen them. `resolved` is stored as `paid`. Sending `paid` or `dismissed` on an open row does stick, which is how a paid deal stops alerting.

### Fields

| Field | Required | Notes |
|---|---|---|
| `agentName` | yes | Former teammate |
| `mlsId` | key | Preferred identity |
| `address` | key if no MLS id | Street line |
| `closeDate` | key if no MLS id | `YYYY-MM-DD` or `M/D/YYYY` |
| `city`, `zip` | no | |
| `side` | no | `buy`, `list`, or `both` (`List / Buy` is accepted) |
| `clientName` | no | Client on title |
| `fubPersonId` | no | Digits only is fine. The email links to `https://therolandteam1.followupboss.com/2/people/view/<id>` (`FUB_ACCOUNT_SUBDOMAIN` overrides the subdomain) |
| `fubName` | no | Link text |
| `fubSource` | no | Lead source, as the sender classified it |
| `confidence` | no | Stored and shown as sent. `Strong`, `Medium`, `Low`, or any short label |
| `evidence` | no | Summary. Stored, shown on the admin page, not in the email table |
| `notes` | no | |
| `status` | no | `open` (default), `paid`, `dismissed`. `resolved` means `paid` |

Snake_case aliases (`agent_name`, `mls_id`, `close_date`, `client_name`, `fub_id`, `fub_name`, `fub_source`, `evidence_summary`) are accepted.

### Example

```http
POST /api/referral-watch/alerts
Authorization: Bearer $REFERRAL_WATCH_INGEST_TOKEN
Content-Type: application/json
```

```json
{
  "agentName": "Amber Holliday",
  "address": "594 Juniper Rock Ave #59",
  "city": "North Las Vegas",
  "zip": "89081",
  "mlsId": "2640672",
  "side": "buy",
  "closeDate": "2025-01-23",
  "clientName": "Jhomar Nato",
  "fubPersonId": "63022",
  "fubName": "Jhomar Nato",
  "fubSource": "Zillow Preferred",
  "confidence": "Strong",
  "evidence": "FUB contact created before the agent left, team source.",
  "status": "open"
}
```

Response:

```json
{ "ok": true, "upserted": 1, "results": [{ "dedupeKey": "mls:2640672", "status": "open", "created": true }] }
```

Mark a deal paid so it never alerts again:

```json
{ "mlsId": "2640672", "agentName": "Amber Holliday", "status": "paid" }
```

The same call with an array posts a batch. One invalid item rejects the whole request with `400` and writes nothing.

## GET /api/referral-watch/alerts

Same bearer token. Returns open findings only (`paid` and `dismissed` are omitted), newest first, up to 500. If Postgres is not configured the response is `503` `{ "ok": false, "error": "store unavailable" }` rather than an empty list.

```json
{ "ok": true, "count": 1, "alerts": [ { "dedupeKey": "mls:2640672", "status": "open", "confidence": "Strong" } ] }
```

The admin list, including paid and dismissed rows, is `/admin/referral-watch?key=ADMIN_TOKEN`.

## What the email shows

Inside **(Segment Watch) Daily Summary**:

1. The Referral watch card links to `/admin/referral-watch` (not `/admin/closings`). It shows how many items are new, and how many findings are still open.
2. **Referral findings** — a table of open ingested rows with `emailed_at` still empty: agent, property, close date, client on title, FUB contact, lead source, confidence. Paid and dismissed rows are absent.
3. **Also seen in MLS (listing side)** — only when `REFERRAL_WATCH_AUTO_ENABLED="true"`. Each line is labeled **MLS name match**. Listing agent only. The close date or the contract-date proxy must be **after** the agent's departure date (same day does not count). A property that already has any ingested finding, including a paid one, is left out. Buyer-side MLS names are not listed.

With the auto flag off (the default), the card counts the previous ungated list-agent name matches on new closings and new listings, minus properties that already have an ingested finding, and those matches are listed under the card as **List-agent name match**. The number in the header is the ingested rows plus that list (or plus the MLS list, when the auto flag is on). **No new referral findings** is printed only when that number is zero, so the header and the body stay the same count. The secondary MLS list is not rendered while the auto flag is off.

Low-confidence ingested rows are shown as sent. This endpoint does not drop them and does not recompute confidence.

## Roster and departure dates

`src/content/formerDepartures.ts` holds the 95 Slack member ids and deactivation dates. `npm run referral-watch:seed-roster` upserts them into `team_members`. The monthly Slack sync (`/api/cron/slack-roster-sync`) does the same seed, then records new members as Active and, for a member it sees as deactivated, sets a departure date only when one is not already stored. The earlier date wins. Slack's `users.list` does not include a historical deactivation time, so a brand-new deactivation is stamped with the Pacific date of that sync.

Molly Roland is in the seed with `excluded: true` and is not in `src/content/formerAgents.ts`. The matcher skips excluded rows. Clear `excluded` on her `team_members` row if she should count again.

## Seeding the audit CSV

Do not commit the audit file.

```
npm run referral-watch:import -- path/to/audit-results.csv --dry-run
npm run referral-watch:import -- path/to/audit-results.csv
```

Filter:

- **paid** — street is 128 Pollentia, 6117 Musas Garden, or 4121 Story Rock
- **open** — `confidence` starts with `STRONG` and `review_flag` is `Review`
- **skip** — everything else

Needs `DATABASE_URL` (or `POSTGRES_URL`) to write. `--dry-run` only prints counts.

## MLS agent names

Repliers listings expose listing-side names on `agents[].name`. In the published schema, `agents[].position` is a license title such as `"Salesperson"`, not buy versus list. There is no documented `buyerAgentName` / `coopAgentName` / `sellingAgentName`. `src/lib/idx/closings.ts` `agentsByRole` fills `buyerAgent` only when an agent object carries `type`, `role`, `agentType`, or `side` that reads as buyer/coop/selling, or when one of those top-level fallbacks is present. The closings query asks for `agents` (and `listAgentName` / `listingAgentName`). It does not ask for a buyer-name field the schema does not define. Treat buyer-side names as unreliable. The auto list does not use them.

The contract-date proxy is `timestamps.unavailableDate` (when the listing became unavailable). Repliers does not publish a purchase-contract date. The close date is `soldDate`, then `timestamps.closedDate`.

## Env vars

| Var | Purpose |
|---|---|
| `REFERRAL_WATCH_INGEST_TOKEN` | Bearer secret. Unset = the ingest API rejects every request. |
| `REFERRAL_WATCH_AUTO_ENABLED` | Exactly `"true"` to add the listing-side MLS name-match list. Default off. |

No other new variable. The email still uses the existing report sender (`RESEND_API_KEY`, `HOMEOWNER_FROM_EMAIL`, `REPORTS_EMAIL_TO`).
