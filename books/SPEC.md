# Books phase 1 spec

One entity: Mike S Roland LLC. "The Roland Team" is the DBA and appears on report titles only. Every table has `entity_id`. Inactive personal-type accounts stay on the chart.

In-scope feeds, last 4 only: Wells Fargo 8000, 5283, 2174, 6641, Initiate Business Checking 1465, 3105, and 3091, Signify Business Essential Card 5166, and the American Express business card (suffixes 3007 and 2009, one liability). Other linked institutions are ignored. `POST /api/ingest/finance` matches those feeds by institution and last-4, skips pending rows, and upserts posted rows with the same conflict rules as Plaid.

Categorization order: deterministic vendor rule, then a prior merchant, then an AI suggestion with a confidence cap. Auto-post only for a rule or history hit. Never auto-post Ask Income, Ask Expenses, or any equity account. Card payments, brokerage transfers, and personal-card items wait for review. Transfers between the team's own bank accounts are transfers, not expenses. LPT Realty deposits wait for a closing, except revenue-share deposits, which post to Revenue Share.

Commission recording changed in October 2026. From that month, each file is a journal (`MSR-YYYY-MM-NN`): credit gross income, debit the brokerage transaction fee, agent payout, referral, and coordinator fee, debit the bank for net cash. August and September use the same lines posted against the deposit (`split_deposit`). Posting is refused unless gross + fee income − net = every deduction.

Phase 1 reports are the monthly profit and loss (amount and percent of income) and the transaction detail. Other statement pages are phase 2.

The October 2026 summary targets ($256,220.31 income through $54,790.20 net income) are a config check (`books reconcile`) run on the live ledger. Tests use synthetic fixtures. Real transactions, bank exports, client names, and disbursement PDFs stay out of git.
