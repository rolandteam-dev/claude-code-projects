# Mail setup for mail.therolandteam.com

Ruuster will send from the subdomain `mail.therolandteam.com` through Resend. Do this before any warm-up send. The wake-up sequence itself is not built yet.

Nothing in this file is a street address. The postal address that CAN-SPAM requires is an environment variable (`POSTAL_ADDRESS` or `HOMEOWNER_POSTAL_ADDRESS`). Sends stay off until that variable is set.

## Add the domain in Resend

1. In Resend, open Domains and add `mail.therolandteam.com`.
2. Pick the region closest to the people you mail. The examples below use `us-east-1`. If you pick another region, the MX hostname changes. Copy the value Resend shows.
3. Leave the return path as the default `send` subdomain unless `send.mail.therolandteam.com` is already taken. The return path is chosen once and cannot be edited later.
4. Leave open tracking and click tracking off for the warm-up. Tracking links are an extra reputation risk on a new subdomain.

Resend then shows a Records tab. Copy those rows exactly. The tables below are the usual shape so you know what you are looking at. If the dashboard disagrees with this page, the dashboard wins.

Domains created after August 2026 may be given CNAME records instead of the MX plus TXT pair. A CNAME cannot sit on a name that already has another record. Add whatever the Records tab lists, and do not also invent the older pair beside it.

If DNS is on Cloudflare, leave these records as DNS only (grey cloud). Proxying stops verification.

## Records to add

Do not put any of these on the root domain `therolandteam.com`. An MX on the root would take over the inbox the team already uses. These names are all under `mail.therolandteam.com`.

### SPF and return path

| Type | Name | Value | Priority |
| --- | --- | --- | --- |
| MX | `send.mail.therolandteam.com` | `feedback-smtp.us-east-1.amazonses.com` | 10 |
| TXT | `send.mail.therolandteam.com` | `v=spf1 include:amazonses.com ~all` | |

The MX is only so mailbox providers can send bounce and complaint notices back to Resend. It does not receive mail for people. Mail to a person at `mail.therolandteam.com` will not arrive unless you add a separate inbound setup later. Use Reply-To toward the inbox the team already reads.

Replace `us-east-1` with the region you chose in Resend.

### DKIM

Resend generates this key. Paste their value. Do not reuse an example key from the docs or from another domain.

| Type | Name | Value |
| --- | --- | --- |
| TXT | `resend._domainkey.mail.therolandteam.com` | `p=PASTE_THE_VALUE_RESEND_SHOWS` |

On Cloudflare, the name box is often just `resend._domainkey.mail` because the zone already appends `therolandteam.com`. Match the host you already use for other records in that zone.

### DMARC, in three stages

Add this on the sending subdomain, not instead of any DMARC record that already exists on the root.

Start here and leave it until you have looked at reports:

| Type | Name | Value |
| --- | --- | --- |
| TXT | `_dmarc.mail.therolandteam.com` | `v=DMARC1; p=none; rua=mailto:dmarc@therolandteam.com; fo=1; adkim=r; aspf=r` |

`p=none` monitors. It does not reject mail. Point `rua` at a mailbox someone actually reads. Create `dmarc@therolandteam.com` first, or swap in a mailbox that already exists.

After reports show the mail is aligned, and bounces stay under 2% and complaints stay under 0.1%:

`v=DMARC1; p=quarantine; pct=100; rua=mailto:dmarc@therolandteam.com; fo=1; adkim=r; aspf=r`

After quarantine has been quiet:

`v=DMARC1; p=reject; pct=100; rua=mailto:dmarc@therolandteam.com; fo=1; adkim=r; aspf=r`

Alignment stays relaxed (`adkim=r; aspf=r`) because Resend's return path is the `send` subdomain. DMARC still passes when DKIM aligns. Do not switch the root domain's existing mail to `p=reject` as part of this work.

If the root domain has no DMARC record at all, add a separate `p=none` record on `_dmarc.therolandteam.com` so spoofed mail to the root shows up in reports. That is a monitor only.

## Check that it verifies

Resend often verifies within 15 minutes. DNS can take up to 72 hours. Use the Records tab status, or [dns.email](https://dns.email/), and confirm:

- DKIM is present and matches the dashboard.
- The SPF TXT on `send.mail.therolandteam.com` is exactly one record, and it includes `amazonses.com`.
- The MX on that same name points at the feedback host for your region, priority 10.
- DMARC is `p=none`.
- The root domain's existing MX records are unchanged.

Send the first messages only from an address at `mail.therolandteam.com`. An address at `therolandteam.com` will not pass on this domain.

## List verification

Do not mail the raw export.

1. Run the read-only buyer count in `docs/ruuster/buyer-count.md` and read `exclusionList`. Zero means the AgentLoft / Ylopo list was empty. Fix that before anyone is mailed.
2. Verify the remaining addresses with a list verifier (NeverBounce, ZeroBounce, or similar). Drop invalid, risky, and unknown results.
3. The send rules also skip role addresses, disposable domains, bounces, complaints, unsubscribes, the `AgentLoft Alerts` and `AgentLoft` tags, excluded pipeline stages, and anyone tagged Seller. Verification is still worth doing first so those bad addresses never count against the new domain.
4. Keep the exclusion file out of git. Import it into Postgres before live sends (`docs/ruuster/exclusions.md`).

## Warm-up

The shared gate stays shut until `RUUSTER_SEND_ENABLED` is exactly `true`, a postal address is set, the exclusion list has at least one address, and the domain is not paused.

Daily caps, midnight to midnight Pacific, once `RUUSTER_WARMUP_START_DATE` is set:

| Week | Default cap per day |
| --- | --- |
| 1 | 50 |
| 2 | 100 |
| 3 | 250 |
| 4 | 500 |
| 5 | 1,000 |
| After week 5 | 1,000, unless `RUUSTER_STEADY_DAILY_CAP` says otherwise |

With no start date the cap stays at 50. Each person gets at most one message per rolling 7 days (`RUUSTER_WEEKLY_CONTACT_CAP`, default 1).

Sending pauses on its own when bounces reach 2% (after at least 50 sends). Complaints pause sooner while volume is low: 3 complaints in total, or 2 in a single day, through the first 1,000 sends. After that, complaints pause when they exceed 0.1% of sends over the trailing 7 days. A rate that lands on 0.1% does not pause. `RUUSTER_SEND_PAUSED=true` pauses by hand.

During the warm-up, watch the Resend dashboard and the DMARC reports. Do not raise the caps by hand while a pause is on. The v1 listing email is in `docs/ruuster/v1.md`. Turning `RUUSTER_SEND_ENABLED` on is what allows that sequence to send.
