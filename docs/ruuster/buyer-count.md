# Counting buyer contacts

This command answers one question: after suppression and the AgentLoft / Ylopo exclusion list, how many Follow Up Boss buyer contacts are eligible for a later wake-up, and how do those eligible contacts break down by stage and source?

It prints counts. It does not print names, email addresses, phone numbers, or street addresses. It cannot update Follow Up Boss. The only client it builds is a GET client, and even that stays off until you turn a flag on.

## Before you run it

1. Import the AgentLoft / Ylopo list into Postgres (`docs/ruuster/exclusions.md`), or point `RUUSTER_EXCLUSION_FILE` at a file outside this repo, or put a short list in `RUUSTER_EXCLUSION_EMAILS`. The count unions every source that is set.
2. One email address per line is enough. Commas work too. Lines starting with `#` are ignored.
3. A missing file stops the command. An empty list still prints a count, and the output says sends stay off until the list has at least one address.

Buyer means a contact tagged `Buyer` or `Buyer Lead`, and not tagged `Seller`. Set `RUUSTER_BUYER_TAGS=*` to count every contact who is not tagged `Seller`. Set `SELLER_AUTO_TAG` if the seller tag is not the word Seller.

Contacts tagged `Bounced`, `Unsubscribed`, `Complained`, `Do Not Email`, `AgentLoft Alerts`, or `AgentLoft` are not eligible. `FUB_SUPPRESS_TAGS` changes the first set, same as the homeowner seller path. `RUUSTER_EXCLUSION_TAGS` changes the AgentLoft set.

Contacts in these stages are not eligible: `Closed`, `Under Contract`, `Submitting Offers`, `Showing Homes`, `Appointment Set`, `Met with Customer`, `Sphere`, `Recruiting`, `Referred Out`, `Vendor`, `Listing Agreement`. `RUUSTER_EXCLUDED_STAGES` overrides that list. Match is case-insensitive.

## Try it on a file first

Save a JSON array of people (the same shape Follow Up Boss returns) and run:

```bash
npm run ruuster:count -- --fixture ./people.json
```

Nothing is sent and Follow Up Boss is not called. The process prints JSON: `scanned`, `buyers`, `eligible`, `ineligible`, `byStage`, `bySource`, `exclusionList`.

## Run it against Follow Up Boss

From a machine that already has `FUB_API_KEY` in the environment:

```bash
RUUSTER_COUNT_ALLOW_LIVE=true npm run ruuster:count -- --live
```

`RUUSTER_COUNT_ALLOW_LIVE` must be exactly `true`. Without it, `--live` refuses to run and does not call Follow Up Boss.

The command pages with GET and asks only for emails, tags, stage, and source. If Follow Up Boss rejects that field list, it retries once without the filter. Extra fields in the response are dropped before the totals are printed. A `next` link that is not on `api.followupboss.com` is refused. If the read fails, the process exits with an error and does not print a partial census of people.

`truncated: true` means the page cap (2,000 pages) was hit and the totals are incomplete.

Check `exclusionList` before trusting `eligible`. Zero means the combined exclusion list did not contain an address.
