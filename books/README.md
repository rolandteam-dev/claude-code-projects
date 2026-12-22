# Books — Mike S Roland LLC

Phase 1 of an in-house ledger for Mike S Roland LLC (DBA The Roland Team). It is meant to run beside the outside bookkeeping service for two or three monthly closes. This folder is self-contained so it can move to its own repository later. It does not mount routes on the marketing site.

Money is integer cents. Journals are append-only. A correction is a reversing entry. A closed month rejects new lines.

## What Phase 1 does

- Chart of accounts and one entity, multi-entity ready (`entity_id` on every table).
- Plaid sync and token-protected finance ingest for the in-scope accounts, stored by last-4 only: Wells Fargo 8000, 5283, 2174, 6641, 1465, 3105, 3091, the Signify card 5166, and the Amex card (masks 3007 and 2009 post to the same liability).
- Categorization: vendor rules, then prior merchant history, then an AI suggestion. Only a rule or history match can post. History matching accepts a short bank-feed merchant (`STAPLES`) against a longer Simple Numbers statement key when every matching history row codes to the same account. If the same merchant maps to more than one account (Gusto, mobile deposits, NMLS), the transaction stays in Review. Recurring `ZILLOW` / `ZILLOW AGENT SOLUTIO` charges post to Follow Up Boss. Ask buckets and equity never auto-post. AI suggestions always wait for a person.
- Commission journals. October 2026 onward uses one journal per closing. August and September use the same lines as a split deposit. Gross, deductions, and net cash must tie before posting.
- Gusto payroll import from CSV or JSON (including Gusto API payroll objects with `totals`). Fee, employer tax, wages, and contractor payees named in `GUSTO_PAYEE_MAP` are journaled once. Matching Wells Fargo 6641 Gusto withdrawals are ignored so payroll cash is not expensed a second time.
- Monthly profit and loss with percent of income, plus transaction detail, as PDF and Excel. Drive upload when a service account is configured.
- Monthly / quarterly P&L Review (`GET /api/reports/pnl-review`) with Tax View vs Business View, the 1-2-3 buckets, Andy's 2026 benchmarks, a data-readiness gate, and a Core Team vs SOI-only roster.
- `books reconcile` compares a month to a target file or to an imported P&L detail and prints line-item diffs. The October 2026 acceptance totals live in `config/october_2026_targets.example.json` and are checked against the live ledger, not in unit tests.

## Layout

```
books/
  src/ledger/     Python package (FastAPI, posting, reports)
  migrations/     Postgres schema
  config/         Acceptance target and a synthetic closing example
  web/            Next.js review UI (its own app)
  tests/          Synthetic fixtures only
```

## Local setup

```bash
cd books
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements-dev.txt
export PYTHONPATH=src
export DATABASE_URL=postgresql://books:books@localhost:5432/books
python -m ledger.cli migrate
pytest
```

API:

```bash
PYTHONPATH=src python -m ledger.cli serve
```

Review UI, from `books/web` (port 3210, so it does not take the marketing site's port):

```bash
npm install
npm run dev
```

Set `BOOKS_API_URL` if the API is not on `http://127.0.0.1:8000`. With no Google OAuth client id, the UI opens in local review mode. Set `BOOKS_ALLOW_DEMO=1` only on a local database, then use **Load synthetic sample**. That sample is invented. It is not a client file.

SQLite works for a local demo (`DATABASE_URL=sqlite:////tmp/books.sqlite`). Railway should use Postgres. The SQL migration runs only on Postgres.

## Railway

Create a **separate** Railway service. Set the service root directory to `books/`, not the repository root. The Dockerfile in this folder is the build. Do not point the rolandluxury.com Vercel project at this folder.

1. Add a Postgres plugin in the same project. Railway injects `DATABASE_URL`.
2. Set the env vars below. Leave secrets out of git.
3. Start command is already `python -m ledger.cli serve`. The service migrates and seeds on boot.
4. Optional second service, or a cron, runs `python -m ledger.cli sync-plaid`. It is not scheduled by default.
5. Deploy the Next.js app in `books/web` on its own (Vercel or another Railway service) with `BOOKS_API_URL` pointing at the private API. This phase does not deploy either one.

## Plaid link flow

The service needs its own Plaid keys. A personal finance connection is not a credential this process can use.

1. Create a Plaid application. Set `PLAID_CLIENT_ID`, `PLAID_SECRET`, and `PLAID_ENV` (`sandbox` until the production secret is approved).
2. Run Plaid Link for Wells Fargo and for American Express. Link returns a `public_token`.
3. Exchange it (the access token is printed once; put it in Railway, do not commit it):

```bash
PYTHONPATH=src python -m ledger.cli plaid-exchange <public_token>
```

4. Store the Wells Fargo access token in `PLAID_ACCESS_TOKEN_WELLS_FARGO` and the Amex token in `PLAID_ACCESS_TOKEN_AMEX`.
5. `python -m ledger.cli sync-plaid` pulls transactions, upserts by Plaid id, and folds a pending row into the posted id. Accounts outside the in-scope masks are ignored. `PLAID_SYNC_START` defaults to `2026-08-01`.

## Finance ingest

`POST /api/ingest/finance` accepts normalized transactions from an external daily sync. `books-api` has no public Railway domain, so callers use the `books-web` URL:

```bash
curl -X POST "$BOOKS_WEB_URL/api/ingest/finance" \
  -H "Authorization: Bearer $BOOKS_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"transactions":[{"external_id":"fin:example-1","institution":"Wells Fargo","mask":"8000","date":"2026-10-03","amount_cents":425,"name":"SYNTHETIC MERCHANT","pending":false}]}'
```

The route bypasses Google sign-in and requires `Authorization: Bearer <BOOKS_API_TOKEN>`. A missing token is 401, an invalid token is 403, and an unset `BOOKS_API_TOKEN` is 403. Pending rows are skipped. Posted rows upsert on `(entity_id, plaid_txn_id)` with ids stored as `fin:<id>`. Amounts use the Plaid sign convention (positive = outflow). The response is `{inserted, updated, skipped_pending, skipped_unmatched, conflicts}`. Do not put real transactions or the token in git.

## Review API

The Review UI still uses Google sign-in and the `books_session` cookie. Callers that send a valid `Authorization: Bearer <BOOKS_API_TOKEN>` header can use the same review proxy without that cookie:

```bash
curl "$BOOKS_WEB_URL/api/proxy/transactions?status=suggested&limit=50&offset=0" \
  -H "Authorization: Bearer $BOOKS_API_TOKEN"

curl "$BOOKS_WEB_URL/api/proxy/accounts" \
  -H "Authorization: Bearer $BOOKS_API_TOKEN"

curl -X POST "$BOOKS_WEB_URL/api/proxy/transactions/123/decide" \
  -H "Authorization: Bearer $BOOKS_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"account_code":"exp.oh.sup.supplies","create_rule":false,"bulk":false}'
```

The same bearer check covers the other `/api/proxy/...` read and decide routes. Query strings are forwarded unchanged. A missing or invalid bearer token on those API calls is 401. An unset `BOOKS_API_TOKEN` is 403. Browser requests with no session and no `Authorization` header still redirect to `/login`.

## Historical Simple Numbers import and closing bulk load

These routes use the same `BOOKS_API_TOKEN` as the daily finance sync. Call them on the public `books-web` URL after deploy. `pdftotext -layout report.pdf report.txt` is the expected text export. The importer accepts both Simple Numbers date formats (`MM/DD/YYYY` on 2024–early 2025 reports and `YYYY-MM-DD` on later month-end reports) and learns vendor history from Memo/Description, the bank or card text. Account names, repeated QBO Name labels, and page numbers are stripped so they do not become vendor keys. Re-import the saved 2024–April 2025 reports after deploy so history is rebuilt from the cleaned memos.

Learn rules from one or more P&L Detail exports, then re-run categorization on unreviewed transactions:

```bash
# one report
curl -X POST "$BOOKS_WEB_URL/api/ingest/sn-detail" \
  -H "Authorization: Bearer $BOOKS_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"month\":\"2026-10\",\"learn_history\":true,\"recategorize\":true,\"text\":$(python3 -c 'import json,sys; print(json.dumps(open(sys.argv[1]).read()))' report.txt)}"

# several months in one call
curl -X POST "$BOOKS_WEB_URL/api/ingest/sn-detail" \
  -H "Authorization: Bearer $BOOKS_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"learn_history":true,"recategorize":true,"reports":[{"month":"2025-04","text":"..."},{"month":"2026-10","text":"..."}]}'
```

Re-running the same report is idempotent: `sn_line` rows upsert on month + account path, and history rules upsert on merchant key. `POST /api/categorize/rerun` repeats categorization without importing another report.

```bash
curl -X POST "$BOOKS_WEB_URL/api/categorize/rerun" \
  -H "Authorization: Bearer $BOOKS_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
```

Bulk-load closings from JSON or CSV. Dollar fields (`gross`, `net`, …) and cent fields (`gross_cents`, `net_cents`) are both accepted. Rows upsert on `file_no`. A closing that is already posted is skipped.

```bash
curl -X POST "$BOOKS_WEB_URL/api/ingest/closings" \
  -H "Authorization: Bearer $BOOKS_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"post":false,"closings":[{"file_no":"MSR-2026-10-01","property_address":"100 Synthetic Lane","close_date":"2026-10-06","side":"buyer","stream":"team","method":"journal","gross":"10000.00","lpt_fee":"195.00","agent_payout":"4000.00","referral_kind":"zillow","referral":"1500.00","tc_fee":"300.00","net":"4005.00"}]}'
```

Gusto payroll import uses the same token. Send the Phase 1 CSV (`date`, `amount`, `kind`, optional `payee`, `description`, `external_id`) or JSON payroll runs. A Gusto API payroll object with `check_date` and `totals.gross_pay` / `totals.employer_taxes` / `totals.company_debit` is expanded into wages, employer tax, and fee rows. Re-posting the same `external_id` or payroll `uuid` does not journal twice. Gusto debits Wells Fargo 6641 as separate NET, TAX, contractor, and fee withdrawals. Each imported component clears one matching 6641 Gusto withdrawal of that same amount within ±4 days of the pay date. Two identical amounts on the same day each clear one withdrawal.

```bash
# CSV
curl -X POST "$BOOKS_WEB_URL/api/ingest/gusto" \
  -H "Authorization: Bearer $BOOKS_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"text\":$(python3 -c 'import json,sys; print(json.dumps(open(sys.argv[1]).read()))' payroll.csv)}"

# Gusto API payroll JSON
curl -X POST "$BOOKS_WEB_URL/api/ingest/gusto" \
  -H "Authorization: Bearer $BOOKS_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"payrolls":[{"uuid":"synth-payroll-1","check_date":"2026-10-15","fee":"4.00","totals":{"gross_pay":"40.00","employer_taxes":"8.00","company_debit":"52.00"}}]}'
```

Local CLI equivalents, against `DATABASE_URL`:

```bash
pdftotext -layout report.pdf report.txt
python -m ledger.cli import-sn-detail report.txt --month 2026-10 --history --recategorize
python -m ledger.cli import-closings closings.json --post
python -m ledger.cli import-gusto payroll.csv
python -m ledger.cli import-gusto payroll.json
```

## Acceptance check

After the October activity and the twenty closings are in the live database (loaded from a private file, not from git):

```bash
PYTHONPATH=src python -m ledger.cli reconcile \
  --month 2026-10 \
  --target config/october_2026_targets.example.json
```

Or set `BOOKS_PNL_TARGET` to that path, or to a JSON object. The command prints each line, the books amount, the target, and the difference. Exit code 1 means a line is outside the tolerance (default $1.00). Add account paths under `accounts` in the target file when you want line-item parity beyond the seven summary totals. `--sn` compares to rows imported by `import-sn-detail` from a local text export of the outside P&L.

Closing JSON (dollars, not cents) is loaded with `import-closings file.json --post`. See `config/closings.example.json`. Do not commit real property addresses or client names.

## Environment variables

Required names from the brief, plus two optional controls:

| Name | Use |
|---|---|
| `DATABASE_URL` | Postgres connection. `postgres://` URLs are normalized for SQLAlchemy. |
| `PLAID_CLIENT_ID` | Plaid client id |
| `PLAID_SECRET` | Plaid secret |
| `PLAID_ENV` | `sandbox`, `development`, or `production` |
| `PLAID_ACCESS_TOKEN_WELLS_FARGO` | Wells Fargo item |
| `PLAID_ACCESS_TOKEN_AMEX` | American Express item |
| `PLAID_SYNC_START` | Optional. Default `2026-08-01`. Empty keeps the full window. |
| `GUSTO_CLIENT_ID` | Reserved for a later Gusto API. Phase 1 uses CSV. |
| `GUSTO_CLIENT_SECRET` | Reserved |
| `GUSTO_REFRESH_TOKEN` | Reserved |
| `GUSTO_PAYEE_MAP` | Optional JSON of normalized payee to account code |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Drive upload. Share the Books folder with the service account. |
| `DRIVE_REPORTS_FOLDER_ID` | Destination folder |
| `GOOGLE_OAUTH_CLIENT_ID` | Review UI sign-in |
| `GOOGLE_OAUTH_CLIENT_SECRET` | Also signs the session cookie |
| `AUTH_ALLOWED_EMAILS` | Comma-separated allowlist |
| `AI_API_KEY` | Anthropic key. Suggestions only; never auto-posts. |
| `AI_MODEL` | Optional. Default `claude-sonnet-4-5` |
| `APP_BASE_URL` | Review UI origin, used as the OAuth redirect base |
| `BOOKS_API_TOKEN` | When set, the review API requires `Authorization: Bearer`. Required for `POST /api/ingest/finance`, `POST /api/ingest/sn-detail`, `POST /api/ingest/closings`, `POST /api/ingest/gusto`, and `POST /api/categorize/rerun`; those routes stay closed while the variable is unset. The same token also authorizes `/api/proxy/...` review calls (transactions, accounts, decide, and the other proxied read/decide routes) without a Google `books_session` cookie. |
| `BOOKS_API_URL` | Review UI only. Where the Python API listens. |
| `BOOKS_PNL_TARGET` | Optional path or JSON for `books reconcile`. |
| `BOOKS_ALLOW_DEMO` | Set to `1` only on a local database to load synthetic rows. |

Copy `env.example` to `.env`. Values stay out of git.

## Commands

```bash
python -m ledger.cli migrate
python -m ledger.cli seed
python -m ledger.cli serve
python -m ledger.cli sync-plaid
python -m ledger.cli import-gusto payroll.csv
python -m ledger.cli import-sn-detail report.txt --month 2026-10 --history --recategorize
python -m ledger.cli import-closings closings.json --post
python -m ledger.cli import-opening balances.json
python -m ledger.cli report --month 2026-10 --out ./var --drive
python -m ledger.cli reconcile --month 2026-10 --target config/october_2026_targets.example.json
```

Gusto CSV columns: `date` (`YYYY-MM-DD`), `amount` (dollars), `kind` (`fee`, `employer_tax`, `wages`, `contractor`), optional `payee`, `description`, `external_id`. JSON may use the same row shape (`rows`) or Gusto API payroll objects (`payrolls` / `runs`).

Opening balances are a private JSON file: `{"as_of":"2026-07-31","balances":{"bs.bank.8000":"0.00"}}`. Positive amounts are normal balances (cash on hand, or a card balance owed). The plug is Opening balance equity. Do not commit the real file.

## Phase 2

- Balance sheet, statement of cash flows, prior-year comparison, and trailing quarters. The monthly / quarterly P&L Review (tax view vs business view) is in this build.
- Disbursement PDF extraction. Phase 1 is a manual closing form plus JSON import.
- Live Gusto API pull using the reserved client credentials. Phase 1 already accepts a Gusto payroll JSON payload on `POST /api/ingest/gusto`.
- Opening balances for the carried legacy accounts (receivables, advances, loans, inactive cards) loaded from a private file.
- August and September 2026 back-history on the split-deposit method, checked against those reports the same way October is checked.
- A hosted Plaid Link page, instead of the CLI exchange.
- Whatever report layout replaces the current one after the January 2027 bookkeeping platform change.

The reports say cash basis, while commission income is recognized on the closing journal. This replica follows that treatment and prints the note on the P&L. A CPA should confirm it before the outside service is cancelled.
