# Ruuster exclusion list

People already on AgentLoft alerts or Ylopo must not get a Ruuster wake-up. The send gate stays shut until the combined exclusion set has at least one address.

The expanded list is too large for a Vercel environment variable, and a local file path is not available on serverless functions. Store the addresses in Postgres.

## What is excluded

A contact is skipped when any of these is true:

- Their email is on the exclusion list (Postgres, `RUUSTER_EXCLUSION_EMAILS`, or `RUUSTER_EXCLUSION_FILE`, unioned).
- They carry a Follow Up Boss tag in `RUUSTER_EXCLUSION_TAGS`. Default: `AgentLoft Alerts`, `AgentLoft`.
- Their stage is in `RUUSTER_EXCLUDED_STAGES`. Default: `Closed`, `Under Contract`, `Submitting Offers`, `Showing Homes`, `Appointment Set`, `Met with Customer`, `Sphere`, `Recruiting`, `Referred Out`, `Vendor`, `Listing Agreement`. Match is case-insensitive. Unset or blank keeps that default.

`RUUSTER_EXCLUSION_EMAILS` is still useful for a short list. `RUUSTER_EXCLUSION_FILE` still works on a machine that has the file. Neither replaces Postgres for the full AgentLoft + Ylopo list on Vercel.

A missing file fails closed. A Postgres read failure fails closed. An empty combined set fails closed.

## Import

Keep the email file outside this repo. One address per line. Commas work too. Lines starting with `#` are ignored.

Preview the parse with no database write:

```bash
npm run ruuster:import-exclusions -- /path/to/emails.txt --dry-run
```

Write to Postgres (`DATABASE_URL`, or `POSTGRES_URL` / `POSTGRES_DATABASE_URL`):

```bash
npm run ruuster:import-exclusions -- /path/to/emails.txt
```

The command is idempotent: re-running the same file updates `imported_at` and does not duplicate rows. It prints counts only (`parsed`, `skipped`, `inserted`, `alreadyPresent`, `total`). It never prints an address.

The table is `ruuster_exclusions` (`email`, `source`, `imported_at`). Schema is created on first use, the same way the rest of the Ruuster store works.

## Count

The read-only buyer count uses the same combined list and the same stage and tag filters. See `docs/ruuster/buyer-count.md`.
