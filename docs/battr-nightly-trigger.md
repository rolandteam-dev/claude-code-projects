# Battr nightly trigger (Vercel cron → GitHub dispatch)

## Why

GitHub's `schedule:` is best effort. For `.github/workflows/battr-audit.yml` it started
the 1 Dec run about 16 hours late and never started the 2 Dec run. Vercel cron fires on
the minute, so Vercel now does the **starting** and GitHub Actions still does the
**running** (the FUB key and all the other secrets stay in GitHub).

## How it works

```
Vercel cron, 03:00 UTC every night           (vercel.json)
  └─ GET /api/cron/battr-trigger             (Bearer CRON_SECRET)
       └─ POST api.github.com .../workflows/battr-audit.yml/dispatches
            ref=main, inputs: task=audit, trigger=vercel-cron
                 └─ workflow "guard" job: first automated start for this audit day?
                      ├─ yes → "audit" job runs (live only if repo variable BATTR_LIVE=true)
                      └─ no  → skipped, nothing touched
```

* **Time.** 03:00 UTC is 7 PM PST (winter) / 8 PM PDT (summer). Vercel cron is always UTC.
* **Audit day.** The engine files a run under `auditDate(now)` = start time minus 7 hours,
  in Pacific time (`scripts/battr/schedule.mjs`). A 7-8 PM PT start therefore belongs to
  that same evening. The guard uses the same function.
* **Live or dry** is still decided by the `BATTR_LIVE` repository variable. The Vercel
  dispatch cannot switch the audit live by itself.
* **GitHub's `schedule` (02:00 UTC) is kept as a backup.** Both triggers can fire; the
  guard makes that safe:
  1. *Once per audit day.* After an automated (or manual live, full) audit succeeds, the
     workflow commits `battr-logs/nightly/<audit day>.json` with the audit trail. A later
     automated start for the same audit day sees it and skips.
  2. *Not stale.* An automated start between 7 AM and 5 PM PT is last night's slot
     arriving late. It would otherwise be filed under the new day, take that day's
     batch and make the real 7 PM run skip. It is skipped.
  3. A `concurrency` group (`battr-audit`, no cancel) already makes runs queue one at a
     time, and the queued run re-reads the branch tip, so it sees the marker.
* **Manual runs are never guarded.** "Run workflow" with `trigger: manual` (the default),
  dry runs, single-lead tests and `undo` behave exactly as before.
* The dispatch endpoint retries 3 times on a network error or a GitHub 5xx (Vercel does not
  retry failed crons). A duplicate from a retry is harmless: the guard.

## One-time setup (Mike)

Vercel project → **Settings → Environment Variables** → add for **Production**, then
**redeploy** (a new deployment is what registers the cron and picks up the vars):

| Name | Value | Notes |
| --- | --- | --- |
| `CRON_SECRET` | any long random string | Probably already set: the other `/api/cron/*` jobs use it. If so, leave it. Vercel sends it as `Authorization: Bearer …` on every cron call. |
| `GITHUB_DISPATCH_TOKEN` | a GitHub token, see below | Used only to start the workflow. |
| `BATTR_DISPATCH_REPO` | optional | Default `rolandteam-dev/claude-code-projects`. |
| `BATTR_DISPATCH_REF` | optional | Default `main`. |

**Token.** GitHub → Settings → Developer settings → Fine-grained personal access tokens →
*Generate new token*: Resource owner `rolandteam-dev`; Repository access: **only**
`claude-code-projects`; Repository permissions: **Actions: Read and write** (Metadata:
Read-only is added automatically); nothing else. Set an expiry you will remember — **when it
expires the nightly trigger stops** (the route then returns 502 and the GitHub schedule is
the only trigger). A classic token with the `repo` scope also works but is much broader.

## Checking it

* Vercel project → **Logs** (filter `/api/cron/battr-trigger`) or **Settings → Cron Jobs →
  Run** to fire it once on demand. Note: that starts the real workflow, i.e. a real
  nightly audit (live if `BATTR_LIVE=true`); the guard will refuse a second one that day.
* Expect `{"ok":true,"dispatched":"battr-audit.yml",…}`. `401` = bad/missing `CRON_SECRET`,
  `500` = `GITHUB_DISPATCH_TOKEN` not set, `502` = GitHub refused (see `githubStatus`: 401/403
  bad or expired token or missing Actions permission, 404 wrong repo/workflow name, 422 the
  `ref` or an input is wrong).
* GitHub → Actions → "Battr audit": a skipped run's `guard` job log says why.

## Vercel limits that apply

Cron jobs run on production deployments only, in UTC, with no retries. 100 cron jobs per
project on every plan. **Hobby** allows once-per-day crons with ±59 minute precision (and
rejects the deploy for anything more frequent); **Pro** allows per-minute crons with
per-minute precision. This project already has a `*/30 * * * *` cron, so it must be on
Pro, where `0 3 * * *` fires at 03:00 exactly. Each call is one short function invocation
(`maxDuration` 30 s).
